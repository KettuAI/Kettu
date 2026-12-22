// A title Kettu writes for a session whose agent writes none: its first message goes to a
// small model of its agent in a hidden session, removed afterwards as the reports' are. A new
// worktree's branch is named the same way.

import { stripPromptHeaders } from '@shared/prompt-headers'
import { normalizeSessionTitleConstraints } from '@shared/settings'
import {
  stripLegacyBotContextFromContent,
  type ThreadEntry,
  type UserContent,
} from '@shared/thread'
import { targetLanguageLabel } from './language-label'
import { writeTitles, type ModelPick } from './outline-titles'
import type { SessionProviderLaunchSpec } from './providers/adapters'
import type { HiddenRuntime } from './reports'
import { isPreambleSummaryTitle, repeatsFirstMessage, titleWithoutAhead } from './session-updates'

/** The message keeps this much of its text for the title's prompt. */
export const TITLE_PROMPT_CHARS = 2_000
/** Maximum characters of conversation context sent when manually regenerating a session title. */
export const TITLE_CONTEXT_CHARS = 4_000

const SINGLE_TURN_USER_CHARS = 2_200
const SINGLE_TURN_ASSISTANT_CHARS = 1_600
const MULTI_TURN_USER_CHARS = 650
const MULTI_TURN_ASSISTANT_CHARS = 450
const OPENING_TURN_CHARS = 400
const MAX_RECENT_TURNS = 8
const OMITTED_TURNS_MARKER = '[... earlier turns omitted ...]'

// OpenCode's title for a session no model has titled yet.
const UNTITLED = /^(New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const TITLE_STYLE_RULE =
  'Keep it short (about 3 to 6 words in English, or a comparably brief phrase in languages ' +
  'without spaces), and preserve conventional technical terms such as PR, API, or React.'

const BRANCH_INSTRUCTION =
  'Name a Git branch for the work each message below asks for, in two to five English words ' +
  "whatever the message's language, such as fix-rss-feed-timezones. Answer with only a JSON " +
  'object that maps each id to its branch name.'

const NON_LATIN_LANGUAGES: ReadonlySet<string> = new Set([
  'zh',
  'ja',
  'ko',
  'ru',
  'uk',
  'bg',
  'sr',
  'mk',
  'be',
  'el',
  'ar',
  'fa',
  'ur',
  'he',
  'yi',
  'hi',
  'bn',
  'ta',
  'te',
  'ml',
  'kn',
  'mr',
  'gu',
  'pa',
  'th',
  'lo',
  'my',
  'km',
  'ka',
  'hy',
])

const UNICODE_LETTER = /\p{L}/u
const EDGE_PUNCTUATION = /^[\s"'`“”‘’()[\]{}<>:;,!?—–-]+|[\s"'`“”‘’()[\]{}<>:;,!?—–.-]+$/g
const PLAIN_ENGLISH_WORD = /^[A-Za-z](?:[a-z]+(?:['’][a-z]+)?|['’][a-z]+)$/
const HYPHENATED_ENGLISH_WORD = /^[A-Za-z][a-z]+-[A-Za-z][a-z]+$/

export interface SessionTitleRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  message: readonly UserContent[]
  /** Target UI language as a validated BCP 47 tag for session titles. */
  language?: string
  /** Optional user-configured naming constraints appended to the title prompt. */
  constraints?: string
  log(message: string): void
  timeoutMs?: number
  providerLaunch?: SessionProviderLaunchSpec
}

export interface LocalizeSessionTitleRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  /** Upstream auto-generated session title to localize. */
  title: string
  /** Target UI language as a validated BCP 47 tag; omitted to keep the title's own language. */
  language?: string
  /** Optional user-configured naming constraints appended to the localization prompt. */
  constraints?: string
  log(message: string): void
  timeoutMs?: number
  providerLaunch?: SessionProviderLaunchSpec
}

export interface RegenerateSessionTitleRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  /** Conversation context extracted from the session to summarize. */
  context: string
  /** Target UI language as a validated BCP 47 tag for the regenerated title. */
  language?: string
  /** Optional user-configured naming constraints appended to the regeneration prompt. */
  constraints?: string
  log(message: string): void
  timeoutMs?: number
  providerLaunch?: SessionProviderLaunchSpec
}

export interface StepTitleRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  /** Immutable step prefix / name so the model does not repeat it in the dynamic suffix. */
  stepName: string
  /** Substantive output or report summary of the step round. */
  summary: string
  /** Target UI language as a validated BCP 47 tag. */
  language?: string
  /** Optional user-configured naming constraints appended to the prompt. */
  constraints?: string
  log(message: string): void
  timeoutMs?: number
  providerLaunch?: SessionProviderLaunchSpec
}

export type BranchSlugRequest = Omit<SessionTitleRequest, 'language' | 'constraints'>

function primaryLanguageSubtag(language?: string): string {
  const trimmed = language?.trim().toLowerCase() ?? ''
  return trimmed === '' ? '' : (trimmed.split(/[-_]/)[0] ?? '')
}

/** Whether `language` normally writes in a non-Latin script (Chinese, Japanese, Korean, etc.). */
export function expectsNonLatinScript(language?: string): boolean {
  return NON_LATIN_LANGUAGES.has(primaryLanguageSubtag(language))
}

function hasNonAsciiLetter(text: string): boolean {
  for (const ch of text) {
    if (UNICODE_LETTER.test(ch) && (ch.codePointAt(0) ?? 0) > 0x7f) return true
  }
  return false
}

function isPlainEnglishWord(token: string): boolean {
  const cleaned = token.replace(EDGE_PUNCTUATION, '')
  if (cleaned === '') return false
  return PLAIN_ENGLISH_WORD.test(cleaned) || HYPHENATED_ENGLISH_WORD.test(cleaned)
}

/**
 * Returns true when an upstream auto-generated title is clearly an English natural-language phrase
 * that disagrees with a non-English target UI language. Returns false for English UI, titles that
 * already contain non-ASCII letters (such as Chinese), and short technical identifiers like
 * `PR #3486`, `ESLint CI`, or `v0.1.44`.
 */
export function shouldLocalizeUpstreamTitle(title: string, language?: string): boolean {
  const primary = primaryLanguageSubtag(language)
  if (!primary || primary === 'en') return false
  const trimmed = title.trim()
  if (trimmed === '' || hasNonAsciiLetter(trimmed)) return false
  let plainWords = 0
  for (const token of trimmed.split(/\s+/)) {
    if (isPlainEnglishWord(token)) {
      plainWords++
      if (plainWords >= 2) return true
    }
  }
  return false
}

/**
 * Sanitizes optional user-configured session title constraints before embedding them into a
 * lightweight-model prompt. Returns an empty string when blank.
 */
export function sanitizeSessionTitleConstraints(constraints?: string): string {
  if (!constraints) return ''
  return normalizeSessionTitleConstraints(constraints)
}

// The date parts a placeholder may combine, with at most one separator between two of them.
const DATE_PLACEHOLDER = /\{\{((?:YYYY|MM|DD)(?:[-_/. ]?(?:YYYY|MM|DD)){0,2})\}\}/g

/**
 * Sanitizes the naming constraints and fills in their date placeholders, such as `{{YYYY-MM-DD}}`
 * or `{{MMDD}}`, with this computer's own date. Anything else in braces stays as typed. A date is
 * shorter than its placeholder, so the result keeps within the constraints' maximum length.
 */
export function fillSessionTitleConstraints(constraints?: string, now = new Date()): string {
  const parts: Record<string, string> = {
    YYYY: String(now.getFullYear()).padStart(4, '0'),
    MM: String(now.getMonth() + 1).padStart(2, '0'),
    DD: String(now.getDate()).padStart(2, '0'),
  }
  return sanitizeSessionTitleConstraints(constraints).replace(
    DATE_PLACEHOLDER,
    (placeholder, format: string) => {
      const used = format.match(/YYYY|MM|DD/g) ?? []
      // A repeated part, such as the MMMM other tools use for a month's name, is not one of these.
      if (new Set(used).size !== used.length) return placeholder
      return format.replace(/YYYY|MM|DD/g, (part) => parts[part] ?? part)
    },
  )
}

/**
 * Formats sanitized user naming constraints as a delimited clause appended before the final JSON
 * output rule, their dates filled in, or returns an empty string when no constraints are
 * configured.
 */
export function formatSessionTitleConstraintsClause(constraints?: string): string {
  const clean = fillSessionTitleConstraints(constraints)
  if (!clean) return ''
  return (
    'Additional user naming constraints (apply these for language, length, and style, ' +
    'overriding default language or length preferences if they conflict, while still ' +
    `returning only the required JSON object): ${JSON.stringify(clean)}. `
  )
}

/** Builds the lightweight-model instruction for writing a session title in the target UI language. */
export function sessionTitleInstruction(language?: string, constraints?: string): string {
  const target = language?.trim()
  const languageRule = target
    ? `Write the title in ${targetLanguageLabel(target)}, even when the message is in another ` +
      'language or contains URLs, stack traces, file paths, logs, or code.'
    : "Write the title in the message's own language."
  const customRule = formatSessionTitleConstraintsClause(constraints)
  return (
    'Write one concise, natural session title summarizing the task for each message below. ' +
    `${languageRule} ` +
    `${TITLE_STYLE_RULE} ` +
    customRule +
    'Answer with only a JSON object that maps each id to its title.'
  )
}

/**
 * Builds the lightweight-model instruction for rewriting an upstream session title: into
 * `language`, or without one in the title's own unless the constraints ask for another.
 */
export function localizeSessionTitleInstruction(language?: string, constraints?: string): string {
  const goal = language
    ? `natural, concise ${targetLanguageLabel(language.trim())}`
    : 'a natural, concise title that follows the naming constraints, in its own language unless ' +
      'they ask for another'
  const customRule = formatSessionTitleConstraintsClause(constraints)
  return (
    `Rewrite each session title below into ${goal}. ` +
    'Preserve the original meaning and keep conventional technical terms, product names, ' +
    'identifiers, version numbers, and issue or PR numbers (such as PR #3486, API, ESLint, or React) intact. ' +
    `${TITLE_STYLE_RULE} ` +
    customRule +
    'Answer with only a JSON object that maps each id to its localized title.'
  )
}

/**
 * Builds the lightweight-model instruction for manually regenerating a session title from the
 * conversation's latest context, respecting target UI language and optional user naming rules.
 */
export function regenerateSessionTitleInstruction(language?: string, constraints?: string): string {
  const target = language?.trim()
  const languageRule = target
    ? `Write the title in ${targetLanguageLabel(target)}, even when the conversation is in another ` +
      'language or contains URLs, stack traces, file paths, logs, or code.'
    : "Write the title in the conversation's own language."
  const customRule = formatSessionTitleConstraintsClause(constraints)
  return (
    'Write one concise, natural session title summarizing the main topic and latest focus of each ' +
    'conversation below. Focus on what the conversation is currently about if the topic evolved across turns. ' +
    `${languageRule} ` +
    `${TITLE_STYLE_RULE} ` +
    customRule +
    'Answer with only a JSON object that maps each id to its title.'
  )
}

function clipChars(text: string, max: number): string {
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!normalized) return ''
  const chars = Array.from(normalized)
  if (chars.length <= max) return normalized
  if (max <= 1) return chars.slice(0, Math.max(0, max)).join('')
  return `${chars
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`
}

function userContentSnippet(content: readonly UserContent[]): string {
  const cleaned = stripLegacyBotContextFromContent(content) ?? content
  const text = cleaned
    .flatMap((part) => (part.type === 'text' ? [stripPromptHeaders(part.text).trim()] : []))
    .filter((part) => part !== '')
    .join('\n')
  if (text) return text
  const refs: string[] = []
  for (const part of cleaned) {
    if (part.type === 'text') continue
    const ref = part.ref
    switch (ref.kind) {
      case 'attachment':
        if (ref.attachment.name.trim()) refs.push(`[attached ${ref.attachment.name.trim()}]`)
        else refs.push(`[attached ${ref.attachment.type}]`)
        break
      case 'link':
      case 'terminal':
      case 'page':
      case 'device':
      case 'plugin':
        if (ref.name.trim()) refs.push(`[${ref.name.trim()}]`)
        break
      case 'audio':
      case 'video':
        refs.push(ref.name?.trim() ? `[${ref.kind}: ${ref.name.trim()}]` : `[${ref.kind}]`)
        break
      case 'image':
        refs.push('[image]')
        break
      default:
        if (ref.label.trim()) refs.push(`[${ref.label.trim()}]`)
        break
    }
  }
  return refs.join(' ')
}

function assistantSnippet(parts: readonly string[], max: number): string {
  if (parts.length === 0) return ''
  const joined = parts.join('\n\n')
  if (Array.from(joined).length <= max) return clipChars(joined, max)
  return clipChars(parts[parts.length - 1]!, max)
}

/**
 * Extracts bounded conversation context from a session's thread entries for manual AI title
 * regeneration. Prioritizes the latest turns so evolved topics are captured accurately while
 * preserving the opening request on long conversations, and falls back to existing title or
 * description metadata when no local transcript entries are stored yet.
 */
export function titleConversationContext(
  entries: readonly ThreadEntry[],
  fallback?: { title?: string | null; description?: string | null },
): string {
  const turns: { userParts: string[]; assistantParts: string[] }[] = []
  for (const entry of entries) {
    if (entry.kind === 'user') {
      const snippet = userContentSnippet(entry.content)
      if (!entry.steered || turns.length === 0) {
        turns.push({ userParts: snippet ? [snippet] : [], assistantParts: [] })
      } else if (snippet) {
        turns[turns.length - 1]!.userParts.push(snippet)
      }
      continue
    }
    if (entry.kind === 'agent') {
      const reply = entry.markdown.trim()
      if (!reply) continue
      if (turns.length === 0) turns.push({ userParts: [], assistantParts: [] })
      turns[turns.length - 1]!.assistantParts.push(reply)
    }
  }

  const meaningful = turns.filter(
    (turn) => turn.userParts.length > 0 || turn.assistantParts.length > 0,
  )
  if (meaningful.length === 0) {
    const parts: string[] = []
    const existingTitle = fallback?.title ? listedTitle(fallback.title, null) : null
    if (existingTitle) parts.push(`Current title: ${existingTitle}`)
    const desc = fallback?.description?.trim()
    if (desc) parts.push(`Description: ${desc}`)
    return clipChars(parts.join('\n'), TITLE_CONTEXT_CHARS)
  }

  const formatTurn = (
    turn: { userParts: string[]; assistantParts: string[] },
    userMax: number,
    assistantMax: number,
  ): string => {
    const user = clipChars(turn.userParts.join('\n'), userMax)
    const assistant = assistantSnippet(turn.assistantParts, assistantMax)
    const lines: string[] = []
    if (user) lines.push(`User: ${user}`)
    if (assistant) lines.push(`Assistant: ${assistant}`)
    return lines.join('\n')
  }

  if (meaningful.length === 1) {
    return clipChars(
      formatTurn(meaningful[0]!, SINGLE_TURN_USER_CHARS, SINGLE_TURN_ASSISTANT_CHARS),
      TITLE_CONTEXT_CHARS,
    )
  }

  const firstUser = clipChars(meaningful[0]!.userParts.join('\n'), OPENING_TURN_CHARS)
  const opening = firstUser ? `User: ${firstUser}` : ''
  const openingReserve = opening ? Array.from(opening).length + OMITTED_TURNS_MARKER.length + 4 : 0

  const picked: { index: number; text: string }[] = []
  let used = 0
  for (let i = meaningful.length - 1; i >= 0 && picked.length < MAX_RECENT_TURNS; i--) {
    const block = formatTurn(meaningful[i]!, MULTI_TURN_USER_CHARS, MULTI_TURN_ASSISTANT_CHARS)
    const blockLen = Array.from(block).length
    const sep = picked.length > 0 ? 2 : 0
    const budget = i === 0 ? TITLE_CONTEXT_CHARS : TITLE_CONTEXT_CHARS - openingReserve
    if (picked.length > 0 && used + sep + blockLen > budget) break
    picked.unshift({ index: i, text: block })
    used += sep + blockLen
  }

  const firstPicked = picked[0]!
  const sections: string[] = []
  if (firstPicked.index > 0 && opening) {
    sections.push(opening)
    if (firstPicked.index > 1) sections.push(OMITTED_TURNS_MARKER)
  }
  for (const item of picked) sections.push(item.text)
  return clipChars(sections.join('\n\n'), TITLE_CONTEXT_CHARS)
}

/**
 * Extracts bounded conversation context for automatic post-turn session titling when the opening
 * user message had no text (such as an image- or media-only prompt). Ignores internal Kettu
 * system/approval turns and requires at least one non-empty assistant reply after a user message
 * so placeholder media tags alone never lock in a low-signal title.
 */
export function postTurnTitleContext(entries: readonly ThreadEntry[]): string {
  const relevant: ThreadEntry[] = []
  let seenUser = false
  let ignoringTurn = false
  let hasAssistantReply = false
  for (const entry of entries) {
    if (entry.kind === 'user') {
      if (entry.kettu || entry.approval) {
        if (!entry.steered) ignoringTurn = true
        continue
      }
      seenUser = true
      ignoringTurn = false
      relevant.push(entry)
      continue
    }
    if (entry.kind === 'agent') {
      if (!seenUser || ignoringTurn) continue
      if (entry.markdown.trim() !== '') hasAssistantReply = true
      relevant.push(entry)
    }
  }
  if (!hasAssistantReply) return ''
  return titleConversationContext(relevant)
}

/** The message's text parts, joined and cut for the prompt. */
export function titleMessageText(message: readonly UserContent[]): string {
  const cleaned = stripLegacyBotContextFromContent(message) ?? message
  const text = cleaned
    .flatMap((part) => (part.type === 'text' ? [stripPromptHeaders(part.text)] : []))
    .join('\n')
  return Array.from(text).slice(0, TITLE_PROMPT_CHARS).join('')
}

/**
 * Asks the agent for a title from the message in a hidden session of its own, then removes it.
 * Rejects when the agent cannot open one that leaves no trace, fails, takes longer than the
 * timeout or answers with no title.
 */
export function writeSessionTitle(
  runtime: HiddenRuntime,
  request: SessionTitleRequest,
): Promise<string> {
  return writeOneText(runtime, request, titleMessageText(request.message), {
    name: 'the session title',
    what: 'title',
    instruction: sessionTitleInstruction(request.language, request.constraints),
  })
}

/**
 * Asks a lightweight model in a hidden session to write an automatic session title from
 * conversation context (used after the first turn when the opening user message had no text),
 * then removes the hidden session.
 */
export function writeSessionTitleFromContext(
  runtime: HiddenRuntime,
  request: RegenerateSessionTitleRequest,
): Promise<string> {
  return writeOneText(runtime, request, request.context, {
    name: 'the session title',
    what: 'title',
    cut: TITLE_CONTEXT_CHARS,
    instruction: regenerateSessionTitleInstruction(request.language, request.constraints),
  })
}

/**
 * Asks a lightweight model in a hidden session to rewrite an upstream session title into
 * `request.language` or by `request.constraints`, passing only the upstream title itself, then
 * removes the hidden session.
 */
export function localizeSessionTitle(
  runtime: HiddenRuntime,
  request: LocalizeSessionTitleRequest,
): Promise<string> {
  return writeOneText(runtime, request, request.title.trim(), {
    name: 'the localized session title',
    what: 'localized title',
    instruction: localizeSessionTitleInstruction(request.language, request.constraints),
  })
}

/**
 * Asks a lightweight model in a hidden session to regenerate a session title from conversation
 * context in `request.language` (and optional `request.constraints`), then removes the hidden session.
 */
export function regenerateSessionTitle(
  runtime: HiddenRuntime,
  request: RegenerateSessionTitleRequest,
): Promise<string> {
  return writeOneText(runtime, request, request.context, {
    name: 'the regenerated session title',
    what: 'title',
    cut: TITLE_CONTEXT_CHARS,
    instruction: regenerateSessionTitleInstruction(request.language, request.constraints),
  })
}

/**
 * Builds an instruction for writing a concise dynamic step title (6-14 chars in CJK or 2-5 words
 * in English) that summarizes what the workflow step actually worked on without repeating the
 * immutable system step prefix/number.
 */
export function stepTitleInstruction(
  stepName: string,
  language?: string,
  constraints?: string,
): string {
  const target = language ? targetLanguageLabel(language) : null
  const extra = fillSessionTitleConstraints(constraints)
  const langClause = target
    ? `Write the title in ${target}. `
    : 'Write the title in the same language as the summary. '
  return (
    `Write a very short dynamic title for what this workflow step ("${stepName}") worked on or ` +
    `produced. ${langClause}` +
    'Keep it ultra-concise (6 to 14 characters in Chinese/Japanese/Korean, or 2 to 5 words in ' +
    'English). NEVER repeat the step number, brackets, or step name prefix — only describe the ' +
    'concrete focus or outcome. ' +
    (extra ? `Follow these additional naming rules: ${extra}. ` : '') +
    'Answer with only a JSON object that maps each id to its title.'
  )
}

/**
 * Asks a lightweight model in a hidden session for a concise dynamic title suffix for a workflow
 * step round, then removes the hidden session.
 */
export function writeStepTitle(runtime: HiddenRuntime, request: StepTitleRequest): Promise<string> {
  return writeOneText(runtime, request, request.summary.trim(), {
    name: 'the workflow step title',
    what: 'step title',
    instruction: stepTitleInstruction(request.stepName, request.language, request.constraints),
  })
}

/**
 * Asks the agent, as for a title, for a few English words that name a branch for the work the
 * message asks for. The reply is untrusted: only a slug's characters of it may name anything.
 */
export function writeBranchSlug(
  runtime: HiddenRuntime,
  request: BranchSlugRequest,
): Promise<string> {
  return writeOneText(runtime, request, titleMessageText(request.message), {
    name: 'the branch name',
    what: 'branch name',
    instruction: BRANCH_INSTRUCTION,
  })
}

async function writeOneText(
  runtime: HiddenRuntime,
  request: Pick<SessionTitleRequest, 'dir' | 'model' | 'log' | 'timeoutMs' | 'providerLaunch'>,
  text: string,
  {
    name,
    what,
    instruction,
    cut = TITLE_PROMPT_CHARS,
  }: { name: string; what: string; instruction?: string; cut?: number },
): Promise<string> {
  const titles = await writeTitles(runtime, {
    dir: request.dir,
    model: request.model,
    messages: [{ pos: 0, text }],
    cut,
    name,
    ...(instruction === undefined ? {} : { instruction }),
    log: request.log,
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    ...(request.providerLaunch ? { providerLaunch: request.providerLaunch } : {}),
  })
  const title = titles.find((entry) => entry.pos === 0)?.title
  if (!title) throw new Error(`its reply held no ${what}`)
  return title
}

/**
 * A title an agent lists for the session, unless it is empty, says only that the session has no
 * title yet, or repeats the message the session started with.
 */
export function listedTitle(title: string | null, firstMessage: string | null): string | null {
  if (title === null) return null
  const value = titleWithoutAhead(title).trim()
  if (value === '' || UNTITLED.test(value)) return null
  if (repeatsFirstMessage(value, firstMessage)) return null
  if (isPreambleSummaryTitle(value, firstMessage)) return null
  return value
}
