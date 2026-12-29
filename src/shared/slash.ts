import type { KettuCommand } from './agent-host'
import {
  isSkillCommand,
  isStackableCommand,
  qualifiedCommandName,
  type CommandSource,
  type SlashCommand,
} from './thread'

/**
 * Shared slash-token helpers used by both the composer and the agent host.
 *
 * A slash token starts at the beginning of the text, after whitespace, or after
 * a non-ASCII character (such as CJK text), never after an ASCII character like
 * a letter, digit, or path separator (`a/b` and `https://...` stay plain text).
 */

export interface SkillToken {
  from: number
  to: number
  name: string
}

/** Canonical name of Kettu's side-chat command. */
export const SIDE_CHAT_COMMAND = 'btw' as const

/** Alias of Kettu's side-chat command; yields to user, project, or plugin commands/skills. */
export const SIDE_CHAT_ALIAS = 'side' as const

/** Every name of Kettu's side-chat command, canonical first. */
export const SIDE_CHAT_COMMANDS = [SIDE_CHAT_COMMAND, SIDE_CHAT_ALIAS] as const

export type SideChatCommandName = (typeof SIDE_CHAT_COMMANDS)[number]

export interface ParsedSideChatCommand {
  /** Which side-chat command name the user typed. */
  command: SideChatCommandName
  /** The question after the command, or empty string when only the command was typed. */
  question: string
}

const SIDE_CHAT_PATTERN = new RegExp(`^\\/(${SIDE_CHAT_COMMANDS.join('|')})(?:\\s+([\\s\\S]*))?$`)
const AGENT_BUILTIN_SOURCES: ReadonlySet<string> = new Set(['builtin', 'built-in', 'bundled'])

/** Every invocation name a command accepts: its primary name followed by any active aliases. */
export function commandNames(command: Pick<SlashCommand, 'name' | 'aliases'>): string[] {
  return command.aliases?.length ? [command.name, ...command.aliases] : [command.name]
}

/** Whether an agent-reported command source tag explicitly identifies a built-in agent command. */
export function isAgentBuiltinSource(source: unknown): boolean {
  return typeof source === 'string' && AGENT_BUILTIN_SOURCES.has(source.trim().toLowerCase())
}

/**
 * Whether an agent-reported command is a side-chat command that Kettu replaces or hides (any
 * canonical side-chat command, plus an agent's own built-in alias, never a user/project/plugin
 * command or skill).
 */
export function isAgentSideChatCommand(
  command: Pick<SlashCommand, 'name' | 'kind' | 'agentBuiltin'>,
): boolean {
  if (command.name === SIDE_CHAT_COMMAND) return true
  return (
    command.name === SIDE_CHAT_ALIAS && command.agentBuiltin === true && !isSkillCommand(command)
  )
}

/**
 * Whether a user, project, or plugin command/skill claims `name`, so a Kettu alias yields to it.
 * Commands explicitly tagged `agentBuiltin: true` (and not skills) do not claim it; commands whose
 * origin cannot be determined do.
 */
export function isUserClaimedCommand(
  name: string,
  kettu: readonly KettuCommand[],
  agent: readonly SlashCommand[],
): boolean {
  if (kettu.some((command) => command.name === name)) return true
  return agent.some(
    (command) =>
      command.name === name && (isSkillCommand(command) || command.agentBuiltin !== true),
  )
}

/** Which side-chat command names Kettu handles given the host's and agent's commands. */
export function activeSideChatCommands(
  kettu: readonly KettuCommand[],
  agent: readonly SlashCommand[],
): readonly SideChatCommandName[] {
  return isUserClaimedCommand(SIDE_CHAT_ALIAS, kettu, agent)
    ? [SIDE_CHAT_COMMAND]
    : SIDE_CHAT_COMMANDS
}

/**
 * Parses a side-chat command draft, returning the typed command name and trimmed question (empty
 * for the command alone), or null for any other text or an inactive alias.
 */
export function parseSideChatCommand(
  text: string,
  allowed: readonly SideChatCommandName[] = SIDE_CHAT_COMMANDS,
): ParsedSideChatCommand | null {
  if (allowed.length === 0) return null
  const match = SIDE_CHAT_PATTERN.exec(text.trim())
  if (!match) return null
  const command = match[1] as SideChatCommandName
  if (!allowed.includes(command)) return null
  return { command, question: (match[2] ?? '').trim() }
}

/**
 * The name a slash command displays and inserts for `query`: its primary name when that matches
 * (including an empty query), else the first matching alias (prefix match before substring match).
 */
export function slashMatchName(
  command: Pick<SlashCommand, 'name' | 'aliases'>,
  query: string,
): string {
  const needle = query.toLowerCase()
  if (needle === '' || command.name.toLowerCase().includes(needle)) return command.name
  const aliases = command.aliases
  if (!aliases || aliases.length === 0) return command.name
  const prefix = aliases.find((alias) => alias.toLowerCase().startsWith(needle))
  if (prefix !== undefined) return prefix
  const sub = aliases.find((alias) => alias.toLowerCase().includes(needle))
  return sub ?? command.name
}

export type RunningQueueAction = 'queue' | 'steer' | 'quickReply'

/**
 * Executes a running-turn queue button action (Queue, Steer, or Quick reply), letting local slash
 * commands intercept before staged handoff checks or queuing into the main conversation.
 */
export function runRunningQueueAction(
  action: RunningQueueAction,
  deps: {
    interceptLocal: () => boolean
    blockedByHandoff: () => boolean
    queue: (mode: boolean | 'quickReply') => void
    hasPendingModelSwitch: boolean
  },
): 'intercepted' | 'blocked' | 'queued' {
  if (deps.interceptLocal()) return 'intercepted'
  if (deps.blockedByHandoff()) return 'blocked'
  if (action === 'queue') deps.queue(false)
  else if (action === 'steer') deps.queue(!deps.hasPendingModelSwitch)
  else deps.queue(deps.hasPendingModelSwitch ? false : 'quickReply')
  return 'queued'
}

/** Characters that cleanly end an inline `/skill` token (whitespace, punctuation, or non-ASCII). */
const TOKEN_END = /[\s.,;:!?)\]}>'"。，；：！？）、]/

/** Whether a `/` at `at` starts a slash word rather than continuing an ASCII path or URL. */
export function startsSlashWord(text: string, at: number): boolean {
  if (at === 0) return true
  const before = text.charCodeAt(at - 1)
  return /\s/.test(text[at - 1]!) || before > 0x7f
}

/** Whether `pos` cleanly ends a `/skill` token (end of text, whitespace, punctuation, or non-ASCII). */
function endsSlashWord(text: string, pos: number): boolean {
  if (pos >= text.length) return true
  const ch = text[pos]!
  return TOKEN_END.test(ch) || ch.charCodeAt(0) > 0x7f
}

/**
 * Every `/name` skill token in `text`, in order. Only names in `skillNames` match
 * (exact case, since agents receive the text as typed), preceded by a word boundary
 * and followed by whitespace, end-of-text, sentence punctuation, or non-ASCII text.
 */
export function findSkillTokens(text: string, skillNames: readonly string[]): SkillToken[] {
  if (skillNames.length === 0 || !text.includes('/')) return []
  // Longest first so a shorter prefix name never shadows a longer skill name.
  const ordered = [...new Set(skillNames.filter(Boolean))].sort((a, b) => b.length - a.length)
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
    for (const name of ordered) {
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

/** Distinct skill names referenced in `text`, in order of first appearance. */
export function mentionedSkills(text: string, skillNames: readonly string[]): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const token of findSkillTokens(text, skillNames)) {
    if (seen.has(token.name)) continue
    seen.add(token.name)
    names.push(token.name)
  }
  return names
}

export interface Slash {
  /** Where the `/` is. */
  start: number
  /** What follows the `/` up to the end of its word. */
  query: string
}

/** A slash token that was just chosen from the completion list, suppressed from reopening it. */
export interface CompletedSlash {
  /** Where the `/` of the chosen token starts. */
  start: number
  /** The chosen command or skill name without its leading `/`. */
  name: string
}

/**
 * The `/word` the caret is in: the nearest `/` before it in its word that starts a word, with the
 * rest of the word as the query; null otherwise.
 */
export function slashAt(text: string, caret: number | null): Slash | null {
  if (caret === null || caret > text.length) return null
  for (let at = caret - 1; at >= 0 && !/\s/.test(text[at]!); at--) {
    if (text[at] !== '/' || !startsSlashWord(text, at)) continue
    let end = caret
    while (end < text.length && !/\s/.test(text[end]!)) end++
    return { start: at, query: text.slice(at + 1, end) }
  }
  return null
}

/**
 * Whether a recently chosen slash token still stands at its position and the caret has not moved
 * into a different `/word`.
 */
export function keepsCompletedSlash(
  text: string,
  completed: CompletedSlash | null,
  rawSlash: Slash | null,
): boolean {
  if (!completed) return false
  if (rawSlash && rawSlash.start !== completed.start) return false
  const token = `/${completed.name}`
  return text.startsWith(token, completed.start)
}

/**
 * The `/word` that should open the slash completion popover, or null when the caret sits on a
 * recently chosen token or moves back onto the trailing-whitespace boundary of an already-committed
 * skill or leading command (such as `/code-review| `). When `activeTyping` is true (the user is
 * actively typing or editing this slash word before existing whitespace), reaching an exact command
 * or skill name keeps the popover open until confirmed, dismissed, or moved past.
 */
export function slashPopoverAt(
  text: string,
  caret: number | null,
  commands: readonly SlashCommand[],
  completed: CompletedSlash | null = null,
  activeTyping = false,
): Slash | null {
  const found = slashAt(text, caret)
  if (!found || caret === null) return null
  if (completed && found.start === completed.start && found.query === completed.name) {
    return null
  }
  const end = found.start + 1 + found.query.length
  if (!activeTyping && caret === end && end < text.length && /\s/.test(text[end]!)) {
    const exact = commands.find((command) => commandNames(command).includes(found.query))
    if (exact && (isSkillCommand(exact) || found.start === 0)) return null
    const { names, stackable } = leadingNames(commands)
    if (leadingCommands(text, names, stackable).some((led) => led.from === found.start)) return null
  }
  return found
}

/** Snapshot tracked across composer updates to tell active slash typing from caret-only moves. */
export interface SlashPopoverTrackerState {
  readonly text: string
  readonly caret: number | null
  /** Start offset of the slash word currently open in the popover, or null when closed. */
  readonly activeStart: number | null
}

function hasCommittedSlashTokenAt(text: string, start: number, query: string): boolean {
  const end = start + 1 + query.length
  return end < text.length && text.startsWith(`/${query}`, start) && /\s/.test(text[end]!)
}

/**
 * Pure transition for the slash completion popover across text and caret updates.
 * Keeps the popover open while typing an exact command or skill prefix right before existing
 * whitespace (including IME commits and pastes), while still suppressing reopen when moving the
 * caret back onto an already-committed `/cmd arg` or deleting extra trailing spaces.
 */
export function nextSlashPopoverState(
  prev: SlashPopoverTrackerState,
  text: string,
  caret: number | null,
  commands: readonly SlashCommand[],
  completed: CompletedSlash | null = null,
): { state: SlashPopoverTrackerState; slash: Slash | null } {
  const raw = slashAt(text, caret)
  const activeTyping =
    raw !== null &&
    (prev.activeStart === raw.start ||
      (text !== prev.text && !hasCommittedSlashTokenAt(prev.text, raw.start, raw.query)))
  const slash = slashPopoverAt(text, caret, commands, completed, activeTyping)
  return {
    slash,
    state: { text, caret, activeStart: slash ? slash.start : null },
  }
}

/**
 * Stateful per-composer wrapper around `nextSlashPopoverState`, resetting cleanly across draft
 * switches and explicit slash choices while staying idempotent across repeated snapshot reads.
 */
export class SlashPopoverTracker {
  private draft: string
  private state: SlashPopoverTrackerState

  constructor(draft: string, text: string, caret: number | null) {
    this.draft = draft
    this.state = { text, caret, activeStart: null }
  }

  sync(
    draft: string,
    text: string,
    caret: number | null,
    commands: readonly SlashCommand[],
    completed: CompletedSlash | null,
  ): Slash | null {
    if (draft !== this.draft) {
      this.draft = draft
      this.state = { text, caret, activeStart: null }
    }
    const { state, slash } = nextSlashPopoverState(this.state, text, caret, commands, completed)
    this.state = state
    return slash
  }

  reset(draft: string, text: string, caret: number | null): void {
    this.draft = draft
    this.state = { text, caret, activeStart: null }
  }
}

/**
 * The slash list as the composer shows it: the app's own commands, the commands of Kettu's that
 * plugins and the user's folder hold, then the agent's, each of its names once, since an older host
 * may send one twice. A name two of them share is listed for each: the agent's own as it is, a
 * file command with its source before it, as `plugin:command`, or `plugin:command#pluginId` when
 * two commands also share that qualified name; a command of the app's own takes the agent's of its
 * name.
 */
export function mergeCommands({
  builtin,
  kettu,
  agent,
  omitSideChat = false,
}: {
  builtin: readonly SlashCommand[]
  kettu: readonly KettuCommand[]
  agent: readonly SlashCommand[]
  omitSideChat?: boolean
}): SlashCommand[] {
  const builtinNames = new Set(builtin.map((command) => command.name))
  const allBuiltinAliases = new Set<string>()
  const resolvedBuiltin = builtin.map((command) => {
    if (!command.aliases?.length) return command
    const activeAliases = command.aliases.filter((alias) => {
      allBuiltinAliases.add(alias)
      return !isUserClaimedCommand(alias, kettu, agent)
    })
    if (activeAliases.length === command.aliases.length) return command
    const next: SlashCommand = { ...command }
    if (activeAliases.length > 0) next.aliases = activeAliases
    else delete next.aliases
    return next
  })
  const isDroppedAgentCommand = (command: SlashCommand): boolean => {
    if (omitSideChat && isAgentSideChatCommand(command)) return true
    if (builtinNames.has(command.name)) return true
    return (
      allBuiltinAliases.has(command.name) &&
      command.agentBuiltin === true &&
      !isSkillCommand(command)
    )
  }
  const agentOwn = new Map<string, SlashCommand>()
  const agentNames = new Set<string>()
  for (const command of agent) {
    if (isDroppedAgentCommand(command)) continue
    agentNames.add(command.name)
    if (!agentOwn.has(command.name)) {
      agentOwn.set(command.name, command)
    }
  }
  const counts = new Map<string, number>()
  const qualifiedCounts = new Map<string, number>()
  for (const command of kettu) {
    counts.set(command.name, (counts.get(command.name) ?? 0) + 1)
    const qualified = qualifiedCommandName(command.name, command.origin)
    qualifiedCounts.set(qualified, (qualifiedCounts.get(qualified) ?? 0) + 1)
  }
  const files = kettu.map((command): SlashCommand => {
    const clash =
      builtinNames.has(command.name) ||
      agentNames.has(command.name) ||
      counts.get(command.name)! > 1
    const qualified = qualifiedCommandName(command.name, command.origin)
    const qualifiedClash =
      command.origin.kind === 'plugin' &&
      (builtinNames.has(qualified) ||
        agentNames.has(qualified) ||
        qualifiedCounts.get(qualified)! > 1)
    return {
      name: clash
        ? qualifiedCommandName(command.name, command.origin, qualifiedClash)
        : command.name,
      description: command.description,
      ...(command.inputHint === undefined ? {} : { inputHint: command.inputHint }),
      source: command.origin,
    }
  })
  const merged = [...resolvedBuiltin, ...files, ...agentOwn.values()]
  return omitSideChat ? merged.filter((command) => command.name !== SIDE_CHAT_COMMAND) : merged
}

function sourceKey(source: CommandSource | undefined): string {
  if (!source) return 'agent'
  return source.kind === 'plugin' ? `plugin:${source.id}` : source.kind
}

/**
 * A key for each command of the list that no other shares: its source, its name and how many
 * before it had both. Commands that share a name keep their order through every query, so each
 * keeps its key as the matches reorder.
 */
export function slashKeys(commands: readonly SlashCommand[]): Map<SlashCommand, string> {
  const keys = new Map<SlashCommand, string>()
  const counts = new Map<string, number>()
  for (const command of commands) {
    const base = JSON.stringify([sourceKey(command.source), command.name])
    const count = counts.get(base) ?? 0
    counts.set(base, count + 1)
    keys.set(command, `${base}${count}`)
  }
  return keys
}

/** Whether a slash command belongs to the multi-agent group of the slash list. */
export function isMultiAgentSlashCommand(command: Pick<SlashCommand, 'name'>): boolean {
  const name = command.name.trim().toLowerCase()
  return name === 'swarm' || name === 'swarm board'
}

/**
 * The commands whose name holds the query, those that start with it first, each in the agent's
 * order but `/swarm board` and `/swarm` ahead of their peers. The multi-agent commands and the
 * rest each stay together, the group of the best match first, so each group has one heading.
 */
export function orderSlashMatches(
  commands: readonly SlashCommand[],
  query: string,
): SlashCommand[] {
  const needle = query.toLowerCase()
  const starts: SlashCommand[] = []
  const contains: SlashCommand[] = []
  for (const command of commands) {
    const names = commandNames(command)
    if (names.some((name) => name.toLowerCase().startsWith(needle))) starts.push(command)
    else if (names.some((name) => name.toLowerCase().includes(needle))) contains.push(command)
  }
  const matches = [...starts, ...contains]
  const multiAgent = matches.filter(isMultiAgentSlashCommand)
  if (multiAgent.length === 0) return matches
  multiAgent.sort((a, b) => b.name.trim().length - a.name.trim().length)
  const others = matches.filter((command) => !isMultiAgentSlashCommand(command))
  const multiAgentFirst =
    isMultiAgentSlashCommand(matches[0]!) || starts.some(isMultiAgentSlashCommand)
  return multiAgentFirst ? [...multiAgent, ...others] : [...others, ...multiAgent]
}

/**
 * Where the longest of `names` that follows the `/` at `at` ends, 0 for none. A name may hold
 * spaces, as `swarm board` does, and ends at a space, a line break or the end of the text.
 */
function commandEnd(text: string, at: number, names: readonly string[]): number {
  let end = 0
  for (const name of names) {
    const to = at + 1 + name.length
    if (name === '' || to <= end || !text.startsWith(name, at + 1)) continue
    if (to === text.length || text[to] === ' ' || text[to] === '\n') end = to
  }
  return end
}

/**
 * The length of the command the text starts with: `/` and the longest of the names that matches
 * exactly, case included, since the agent receives the text as typed. 0 for none.
 */
export function leadingCommand(text: string, names: readonly string[]): number {
  return text.startsWith('/') ? commandEnd(text, 0, names) : 0
}

/** The names that can lead a text, skills left out, and which of them stack on each other. */
export function leadingNames(commands: readonly SlashCommand[]): {
  names: string[]
  stackable: string[]
} {
  return {
    names: commands.filter((command) => !isSkillCommand(command)).flatMap(commandNames),
    stackable: commands.filter(isStackableCommand).flatMap(commandNames),
  }
}

/**
 * The commands the text starts with, in order: one of `names`, and when that one stacks, each
 * command in `stackable` that follows it on the line with only spaces between. One typed twice is
 * listed twice, since the text is sent as it stands.
 */
export function leadingCommands(
  text: string,
  names: readonly string[],
  stackable: readonly string[] = [],
): SkillToken[] {
  const led = leadingCommand(text, names)
  if (led === 0) return []
  const tokens: SkillToken[] = [{ from: 0, to: led, name: text.slice(1, led) }]
  if (!stackable.includes(tokens[0]!.name)) return tokens
  const spaces = / +(?=\/)/y
  spaces.lastIndex = led
  while (spaces.test(text)) {
    const from = spaces.lastIndex
    const to = commandEnd(text, from, stackable)
    if (to === 0) break
    tokens.push({ from, to, name: text.slice(from + 1, to) })
    spaces.lastIndex = to
  }
  return tokens
}

/** `slash` grown to the whole command or skill it is the first word of, such as `/swarm board`. */
function wholeSlash(text: string, slash: Slash, commands: readonly SlashCommand[]): Slash {
  const known =
    slash.start === 0
      ? commands
      : commands.filter((c) => isSkillCommand(c) || isStackableCommand(c))
  const end = commandEnd(text, slash.start, known.flatMap(commandNames))
  return end > slash.start + 1 + slash.query.length
    ? { start: slash.start, query: text.slice(slash.start + 1, end) }
    : slash
}

/**
 * The text with an exclusive command at its start in place of the word `slash` was typing, and
 * where the caret goes: after the command when the word led the text, else where the word was.
 * Only a leading command whose name is in `names` is replaced, with those stacked on it, so
 * skills stay intact.
 */
export function placeCommand(
  text: string,
  slash: Slash,
  name: string,
  names: readonly string[],
  stackable: readonly string[] = [],
): { text: string; caret: number } {
  const end = slash.start + 1 + slash.query.length
  const head = `/${name} `
  if (slash.start === 0) {
    const rest = text.slice(end).replace(/^ /, '')
    const stacked = leadingCommands(rest, stackable, stackable).at(-1)?.to ?? 0
    const after = stacked ? rest.slice(stacked).replace(/^ /, '') : rest
    return { text: `${head}${after}`, caret: head.length }
  }
  const before = text.slice(0, slash.start)
  const after = text.slice(end)
  let rest = before + (before.endsWith(' ') && after.startsWith(' ') ? after.slice(1) : after)
  let caret = before.length
  const led = leadingCommands(rest, names, stackable).at(-1)?.to ?? 0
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
 * The text with a stackable command among those it starts with, in place of the word `slash` was
 * typing: where the word was when it is one of them, else after the last. A command already there
 * is not added again, and a leading command that does not stack is replaced.
 */
export function stackCommand(
  text: string,
  slash: Slash,
  name: string,
  names: readonly string[],
  stackable: readonly string[],
): { text: string; caret: number; start: number } {
  const before = text.slice(0, slash.start)
  const after = text.slice(slash.start + 1 + slash.query.length)
  const joined = (before === '' || before.endsWith(' ')) && after.startsWith(' ')
  const rest = before + (joined ? after.slice(1) : after)
  const stack = leadingCommands(rest, names, stackable)
  const last = stack.at(-1)
  if (!last || !stackable.includes(last.name)) {
    if (!last || before !== '') return { ...placeCommand(text, slash, name, names), start: 0 }
    const kept = rest.slice(last.to).replace(/^ /, '')
    return { text: `/${name} ${kept}`, caret: name.length + 2, start: 0 }
  }
  const ahead = leadingCommands(before, names, stackable).at(-1)?.to ?? 0
  const inStack = /^ *$/.test(before.slice(ahead))
  const twin = stack.find((command) => command.name === name)
  if (twin) {
    if (!inStack) return { text: rest, caret: before.length, start: twin.from }
    const spaced = last.to === rest.length ? `${rest} ` : rest
    return { text: spaced, caret: last.to + (spaced[last.to] === ' ' ? 1 : 0), start: twin.from }
  }
  if (inStack) return { ...insertSkill(text, slash, name), start: slash.start }
  const added = ` /${name}`
  return {
    text: rest.slice(0, last.to) + added + rest.slice(last.to),
    caret: before.length + added.length,
    start: last.to + 1,
  }
}

/**
 * Builds the slash list for an uncreated Bot draft composer (main or sibling chat before the first
 * turn), merging host Kettu commands with the Bot agent's commands/skills while omitting side-chat
 * commands (still preserving user/project/plugin commands that share the side-chat alias).
 */
export function botDraftSlashCommands({
  kettu,
  agent,
}: {
  kettu: readonly KettuCommand[]
  agent: readonly SlashCommand[]
}): SlashCommand[] {
  return mergeCommands({ builtin: [], kettu, agent, omitSideChat: true })
}

/**
 * Applies a chosen slash entry in place of the word `typed`, or of the whole command it begins:
 * skills insert inline there, stackable commands join those the
 * text starts with, and any other command moves to position 0 and replaces the leading commands.
 * `start` is where the entry now stands.
 */
export function applySlashChoice(
  text: string,
  typed: Slash,
  chosen: SlashCommand,
  commands: readonly SlashCommand[],
): { text: string; caret: number; start: number; name: string } {
  const slash = wholeSlash(text, typed, commands)
  const name = slashMatchName(chosen, typed.query)
  if (isSkillCommand(chosen)) {
    return { ...insertSkill(text, slash, name), start: slash.start, name }
  }
  const { names, stackable } = leadingNames(commands)
  return isStackableCommand(chosen)
    ? { ...stackCommand(text, slash, name, names, stackable), name }
    : { ...placeCommand(text, slash, name, names, stackable), start: 0, name }
}
