// Pure helpers for automatic Inbox messages (`report` on turn finish, `failed` on turn failure).

import {
  AGENT_INBOX_LIMITS,
  resolveAgentInboxSender,
  type AgentInboxArtifact,
  type AgentInboxFact,
  type AgentInboxFinished,
  type AgentInboxFinishedPullRequest,
  type AgentInboxOption,
  type AgentInboxSender,
} from '@shared/agent-inbox'
import { plainLine } from '@shared/plain-line'
import { withoutReplyCards } from '@shared/reply-cards'
import type { AgentId } from '@shared/thread'
import { cutText } from '@shared/whole-text'
import { extractExitCode } from '../attention'
import type { SessionRecord } from '../storage'
import type { CreateAgentInboxItemInput } from './store'

export const AUTO_REPORT_TITLE_MAX_CHARS = 80
export const AUTO_REPORT_CONTEXT_MAX_CHARS = 240

export type AutoInboxPolicy = 'never' | 'when-hidden' | 'always'

export interface InboxSessionMeta {
  sessionId: string
  taskId?: string
  projectPath?: string
  agentId?: AgentId
  agentName?: string
  harness?: string
  botId?: string
  routineId?: string
  taskTitle: string
  turnId?: string
  sender?: AgentInboxSender
}

export interface AutoInboxSessionLike {
  origin: SessionRecord['origin']
  startedBy?: string | null
  remoteStartedBy?: unknown
  side?: unknown
  prepared?: boolean
  routine?: { routineId?: string; runId?: string } | null
  task?: { taskId?: string } | null
  bot?: { botId?: string; role?: 'main' | 'work'; requestId?: string } | null
}

export interface AutoTurnReportInput {
  meta: InboxSessionMeta
  replyMarkdown: string | null | undefined
  steps: number
  durationMs: number
  pullRequests?: AgentInboxFinishedPullRequest[]
  artifacts?: AgentInboxArtifact[]
  unread: boolean
}

export interface AutoTurnFailureInput {
  meta: InboxSessionMeta
  title: string
  description?: string
  error: string
  retryable: boolean
  branch: string | null
  unread: boolean
}

function clamp(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${cutText(trimmed, Math.max(1, max - 1)).trimEnd()}…`
}

/** Cuts `text` to at most `max` characters, backing up to a word boundary when sensible. */
function cutOnWord(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  const budget = Math.max(1, max - 1)
  const slice = cutText(trimmed, budget)
  // If the cut lands right before whitespace, the last word in `slice` is already complete.
  const nextChar = trimmed[slice.length]
  if (nextChar === undefined || /\s/.test(nextChar)) {
    return `${slice.trimEnd()}…`
  }
  const lastSpace = slice.lastIndexOf(' ')
  if (lastSpace >= Math.floor(max / 3)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`
  }
  return `${slice.trimEnd()}…`
}

const BLOCK_START_RE = /^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/
const TABLE_DIVIDER_RE = /^\s*\|?[\s:|-]+\|?\s*$/

/** Splits a plain-text block into individual sentences without splitting dots inside filenames/versions. */
function splitSentences(block: string): string[] {
  const out: string[] = []
  let start = 0
  let i = 0
  while (i < block.length) {
    const ch = block[i]!
    const isCjkEnd = ch === '。' || ch === '！' || ch === '？'
    const isAsciiEnd = ch === '.' || ch === '!' || ch === '?'
    if (isCjkEnd || isAsciiEnd) {
      let end = i + 1
      while (end < block.length && /["'”’）)】」』\]]/.test(block[end]!)) end++
      const followedByBoundary = isCjkEnd || end >= block.length || /\s/.test(block[end]!)
      if (followedByBoundary) {
        const piece = block.slice(start, end).trim()
        if (piece !== '') out.push(piece)
        while (end < block.length && /\s/.test(block[end]!)) end++
        start = end
        i = end
        continue
      }
    }
    i++
  }
  const tail = block.slice(start).trim()
  if (tail !== '') out.push(tail)
  return out
}

/**
 * Extracts `title` (first sentence, Markdown stripped, cut at 80 chars on a word) and `context`
 * (next one or two sentences, at most 240 chars) from a reply without asking a model.
 * Empty replies fall back to the session's title.
 */
export function extractAutoReportText(
  markdown: string | null | undefined,
  fallbackTitle: string,
): { title: string; context?: string } {
  const fallback = cutOnWord(plainLine(fallbackTitle) || 'Finished', AUTO_REPORT_TITLE_MAX_CHARS)
  if (!markdown || !markdown.trim()) return { title: fallback }

  const stripped = withoutReplyCards(markdown).replace(/```[\s\S]*?(?:```|$)/g, '\n\n')
  const rawLines = stripped.split(/\r\n?|\n/)
  const blocks: string[] = []
  let current: string[] = []

  const flush = (): void => {
    if (current.length === 0) return
    const cleaned = plainLine(current.join(' '))
    if (cleaned !== '') blocks.push(cleaned)
    current = []
  }

  for (const line of rawLines) {
    const trimmed = line.trim()
    if (trimmed === '' || TABLE_DIVIDER_RE.test(trimmed)) {
      flush()
      continue
    }
    if (BLOCK_START_RE.test(line)) {
      flush()
      current.push(line)
      // Headings stand as their own sentence block separate from the line below.
      if (/^\s{0,3}#{1,6}\s+/.test(line)) flush()
      continue
    }
    current.push(line)
  }
  flush()

  const sentences: string[] = []
  for (const block of blocks) {
    for (const sentence of splitSentences(block)) {
      sentences.push(sentence)
      if (sentences.length >= 3) break
    }
    if (sentences.length >= 3) break
  }

  if (sentences.length === 0) return { title: fallback }

  const title = cutOnWord(sentences[0]!, AUTO_REPORT_TITLE_MAX_CHARS)
  if (sentences.length === 1) return { title }

  const next = sentences.slice(1, 3)
  let joined = next[0]!
  if (next.length > 1) {
    const sep = /[。！？]["'”’）)】」』]?$/.test(joined) ? '' : ' '
    joined = `${joined}${sep}${next[1]!}`
  }
  const context = cutOnWord(joined, AUTO_REPORT_CONTEXT_MAX_CHARS)
  return context ? { title, context } : { title }
}

/**
 * Resolves the canonical Inbox sender for a session record, matching `resolveAgentInboxSender`.
 */
export function senderOfSessionRecord(
  session: Pick<SessionRecord, 'id' | 'routine' | 'task' | 'bot'>,
): AgentInboxSender {
  return resolveAgentInboxSender({
    sessionId: session.id,
    ...(session.routine?.routineId ? { routineId: session.routine.routineId } : {}),
    ...(session.task?.taskId ? { taskId: session.task.taskId } : {}),
    ...(session.bot?.botId ? { botId: session.bot.botId } : {}),
  })
}

/**
 * Whether turns on `session` post automatic `report`/`failed` Inbox messages:
 * - `'never'` for subagents, sub-sessions started by another session, side chats, prepared/hidden
 *   sessions, and Bot work sessions (which report through their Bot's chat instead);
 * - `'always'` for routine runs, workflow steps, and Bot chats;
 * - `'when-hidden'` for user-started sessions (posts only when no window or device shows it).
 */
export function autoInboxPolicy(session: AutoInboxSessionLike): AutoInboxPolicy {
  if (session.prepared === true) return 'never'
  if (session.side != null) return 'never'
  if (session.origin === 'subagent') return 'never'
  if (typeof session.startedBy === 'string' && session.startedBy.trim() !== '') return 'never'
  if (session.remoteStartedBy != null) return 'never'
  if (session.origin === 'routine' || session.routine?.routineId) return 'always'
  if (session.origin === 'task' || session.task?.taskId) return 'always'
  if (session.origin === 'bot_work' || session.bot?.role === 'work') return 'never'
  if (session.origin === 'bot_main') return 'always'
  if (session.origin === 'user') return 'when-hidden'
  return 'never'
}

/** Builds an automatic completion `report` Inbox item from a finished turn. */
export function buildAutoTurnReport(input: AutoTurnReportInput): CreateAgentInboxItemInput {
  const { title, context } = extractAutoReportText(input.replyMarkdown, input.meta.taskTitle)
  const sender = resolveAgentInboxSender(input.meta)
  const finished: AgentInboxFinished = {
    steps: Math.max(0, Math.round(input.steps)),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    ...(input.pullRequests && input.pullRequests.length > 0
      ? { pullRequests: input.pullRequests }
      : {}),
  }
  const artifacts =
    input.artifacts && input.artifacts.length > 0
      ? input.artifacts.slice(0, AGENT_INBOX_LIMITS.maxArtifacts)
      : undefined
  return {
    ...input.meta,
    sender,
    kind: 'report',
    renderKind: 'report',
    title,
    ...(context !== undefined ? { context } : {}),
    ...(artifacts ? { artifacts } : {}),
    finished,
    unread: input.unread,
    autoGenerated: true,
  }
}

/** Builds an automatic `failed` Inbox item when a turn ends in failure. */
export function buildAutoTurnFailure(input: AutoTurnFailureInput): CreateAgentInboxItemInput {
  const title = clamp(input.title || 'Turn failed', AGENT_INBOX_LIMITS.maxTitleChars)
  const rawContext = input.description?.trim() || input.error.trim()
  const context = rawContext ? clamp(rawContext, 2_000) : undefined
  const sender = resolveAgentInboxSender(input.meta)
  const facts: AgentInboxFact[] = []
  if (input.error.trim() !== '') {
    facts.push({
      label: 'Error',
      value: clamp(input.error.trim(), AGENT_INBOX_LIMITS.maxFactValueChars),
      mono: true,
    })
  }
  const exitCode = extractExitCode(input.error) ?? extractExitCode(input.description)
  if (exitCode !== undefined) {
    facts.push({ label: 'Exit code', value: String(exitCode), mono: true })
  }
  if (input.branch && input.branch.trim() !== '') {
    facts.push({
      label: 'Branch',
      value: clamp(input.branch, AGENT_INBOX_LIMITS.maxFactValueChars),
      mono: true,
    })
  }

  const options: AgentInboxOption[] | undefined = input.retryable
    ? [
        {
          id: 'retry',
          title: 'Retry turn',
          summary: 'Ask the agent to retry the interrupted work.',
          recommended: true,
        },
      ]
    : undefined

  return {
    ...input.meta,
    sender,
    kind: 'failed',
    renderKind: options ? 'decision' : 'question',
    title,
    ...(context !== undefined ? { context } : {}),
    unread: input.unread,
    ...(options ? { options } : {}),
    ...(facts.length > 0 ? { facts: facts.slice(0, AGENT_INBOX_LIMITS.maxFacts) } : {}),
    autoGenerated: true,
  }
}
