// Builds an Inbox auto-archive summary payload from a finished Bot work request before archiving.

import { AGENT_INBOX_LIMITS, isSafeAgentInboxUrl } from '@shared/agent-inbox'
import type { BotRequest } from '@shared/bots'
import { githubReferenceOf } from '@shared/git'
import {
  normalizeArchiveNotDone,
  type AutoArchiveSummaryPayload,
} from '@shared/session-auto-archive'
import { cutText } from '@shared/whole-text'
import { t } from '../i18n'

const NOT_DONE_LABELS =
  '(?:没做的|未完成|未做|不在本次范围|not\\s+done|remaining|out\\s+of\\s+scope)'

// Match bold markers that wrap the colon (e.g. "**没做的：** 首屏图片…") before the plain form
// so trailing bold delimiters are never left inside the captured text while genuine inline bold
// inside the text (e.g. "没做的：**首屏图片**还在抖") stays intact.
const NOT_DONE_BOLD_COLON_RE = new RegExp(
  `^(?:[-*•]\\s*)?(?:\\*\\*|__)\\s*${NOT_DONE_LABELS}\\s*[:：]\\s*(?:\\*\\*|__)\\s*(.+)$`,
  'i',
)
const NOT_DONE_LINE_RE = new RegExp(
  `^(?:[-*•]\\s*)?(?:(?:\\*\\*|__)\\s*)?${NOT_DONE_LABELS}(?:\\s*(?:\\*\\*|__))?\\s*[:：]\\s*(.+)$`,
  'i',
)

const URL_RE = /\bhttps?:\/\/[^\s<>()[\]"'`]+/gi

function stripMarkdownHeading(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/^__(.+)__$/, '$1')
    .trim()
}

function clamp(text: string, max: number): string {
  const clean = text.trim()
  if (clean.length <= max) return clean
  return `${cutText(clean, Math.max(1, max - 1)).trimEnd()}…`
}

function extractNotDone(raw: string): { body: string; notDone?: string } {
  const lines = raw.split(/\r?\n/)
  const kept: string[] = []
  const notDoneParts: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    const m = NOT_DONE_BOLD_COLON_RE.exec(trimmed) ?? NOT_DONE_LINE_RE.exec(trimmed)
    if (m && m[1]?.trim()) {
      const normalized = normalizeArchiveNotDone(m[1])
      if (normalized) notDoneParts.push(normalized)
    } else {
      kept.push(line)
    }
  }
  const notDone =
    notDoneParts.length > 0
      ? clamp(notDoneParts.join(' '), AGENT_INBOX_LIMITS.maxNotDoneChars)
      : undefined
  return { body: kept.join('\n').trim(), ...(notDone ? { notDone } : {}) }
}

function extractNonPrUrls(raw: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const match of raw.matchAll(URL_RE)) {
    const cleaned = match[0].replace(/[.,;:!?)}\]]+$/, '')
    if (!isSafeAgentInboxUrl(cleaned) || seen.has(cleaned)) continue
    if (githubReferenceOf(cleaned)?.kind === 'pull') continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

function linkHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/**
 * Extracts title, done summary, optional outputs/links, optional not-done scope, and fallback
 * duration from a finished `BotRequest` for writing an Inbox `autoArchiveSummary` before archive.
 */
export function buildBotWorkAutoArchiveSummary(request: BotRequest): AutoArchiveSummaryPayload {
  const rawSummary = request.summary?.trim() ?? ''
  const deliverySummary = request.delivery?.summary?.trim() ?? ''
  const extracted = rawSummary ? extractNotDone(rawSummary) : { body: '' }

  const paragraphs = extracted.body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
  const firstLine = paragraphs[0]?.split(/\r?\n/)[0]?.trim() ?? ''
  const cleanFirstLine = stripMarkdownHeading(firstLine)

  let title: string
  let context: string
  if (deliverySummary) {
    title = clamp(deliverySummary, AGENT_INBOX_LIMITS.maxTitleChars)
    context = clamp(
      extracted.body || deliverySummary || request.title,
      AGENT_INBOX_LIMITS.maxContextChars,
    )
  } else if (
    cleanFirstLine &&
    cleanFirstLine.length <= 80 &&
    !/^(?:[-*•]\s+|\d+[.)、]\s+)/.test(firstLine) &&
    extracted.body.length > firstLine.length
  ) {
    title = clamp(cleanFirstLine, AGENT_INBOX_LIMITS.maxTitleChars)
    const rest = extracted.body.slice(firstLine.length).trim()
    context = clamp(rest || extracted.body, AGENT_INBOX_LIMITS.maxContextChars)
  } else {
    title = clamp(request.title || cleanFirstLine, AGENT_INBOX_LIMITS.maxTitleChars)
    context = clamp(extracted.body || request.title, AGENT_INBOX_LIMITS.maxContextChars)
  }

  const facts: Array<{ label: string; value: string; mono?: boolean; url?: string }> = []
  let link: { label: string; url: string; subtitle?: string } | undefined

  if (request.delivery?.files != null && request.delivery.files > 0) {
    const added = request.delivery.added
    const removed = request.delivery.removed
    facts.push({
      label: t('attention.changedFiles', { count: request.delivery.files }),
      value: added != null && removed != null ? `+${added} -${removed}` : '',
    })
  }

  const urls = extractNonPrUrls(rawSummary)
  for (const url of urls) {
    const host = linkHost(url)
    if (!link) {
      link = { label: host, url }
    } else if (facts.length < AGENT_INBOX_LIMITS.maxFacts) {
      facts.push({ label: host, value: '', url })
    }
  }

  const durationMs =
    typeof request.workedMs === 'number' &&
    Number.isFinite(request.workedMs) &&
    request.workedMs > 0
      ? Math.round(request.workedMs)
      : request.endedAt != null && request.startedAt != null && request.endedAt > request.startedAt
        ? Math.round(request.endedAt - request.startedAt)
        : undefined

  return {
    title,
    context,
    ...(extracted.notDone ? { notDone: extracted.notDone } : {}),
    ...(facts.length > 0 ? { facts } : {}),
    ...(link ? { link } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}
