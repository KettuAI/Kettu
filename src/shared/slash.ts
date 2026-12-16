import { isSkillCommand, type SlashCommand } from './thread'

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
    const exact = commands.find((command) => command.name === found.query)
    if (exact && (isSkillCommand(exact) || found.start === 0)) return null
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
