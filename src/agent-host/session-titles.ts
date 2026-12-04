// A title Kettu writes for a session whose agent writes none: its first message goes to a
// small model of its agent in a hidden session, removed afterwards as the reports' are. A new
// worktree's branch is named the same way.

import { normalizeSessionTitleConstraints } from '@shared/settings'
import { stripLegacyBotContextFromContent, type UserContent } from '@shared/thread'
import { targetLanguageLabel } from './language-label'
import { writeTitles, type ModelPick } from './outline-titles'
import type { HiddenRuntime } from './reports'
import { repeatsFirstMessage, titleWithoutAhead } from './session-updates'

/** The message keeps this much of its text for the title's prompt. */
export const TITLE_PROMPT_CHARS = 2_000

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
}

export interface LocalizeSessionTitleRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  /** Upstream auto-generated session title to localize. */
  title: string
  /** Target UI language as a validated BCP 47 tag. */
  language: string
  /** Optional user-configured naming constraints appended to the localization prompt. */
  constraints?: string
  log(message: string): void
  timeoutMs?: number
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

/**
 * Formats sanitized user naming constraints as a delimited clause appended before the final JSON
 * output rule, or returns an empty string when no constraints are configured.
 */
export function formatSessionTitleConstraintsClause(constraints?: string): string {
  const clean = sanitizeSessionTitleConstraints(constraints)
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

/** Builds the lightweight-model instruction for localizing an upstream English session title. */
export function localizeSessionTitleInstruction(language: string, constraints?: string): string {
  const target = targetLanguageLabel(language.trim())
  const customRule = formatSessionTitleConstraintsClause(constraints)
  return (
    `Rewrite each session title below into natural, concise ${target}. ` +
    'Preserve the original meaning and keep conventional technical terms, product names, ' +
    'identifiers, version numbers, and issue or PR numbers (such as PR #3486, API, ESLint, or React) intact. ' +
    `${TITLE_STYLE_RULE} ` +
    customRule +
    'Answer with only a JSON object that maps each id to its localized title.'
  )
}

/** The message's text parts, joined and cut for the prompt. */
export function titleMessageText(message: readonly UserContent[]): string {
  const cleaned = stripLegacyBotContextFromContent(message) ?? message
  const text = cleaned.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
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
 * Asks a lightweight model in a hidden session to localize an upstream English session title into
 * `request.language`, passing only the upstream title itself, then removes the hidden session.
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
  request: Pick<SessionTitleRequest, 'dir' | 'model' | 'log' | 'timeoutMs'>,
  text: string,
  { name, what, instruction }: { name: string; what: string; instruction?: string },
): Promise<string> {
  const titles = await writeTitles(runtime, {
    dir: request.dir,
    model: request.model,
    messages: [{ pos: 0, text }],
    cut: TITLE_PROMPT_CHARS,
    name,
    ...(instruction === undefined ? {} : { instruction }),
    log: request.log,
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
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
  return value
}
