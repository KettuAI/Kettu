// Parses GitHub Release Markdown bodies for the in-app Release Notes modal:
// 1) Selects the user's locale when a release includes bilingual English/Chinese sections.
// 2) Extracts structured Highlights/Features and Fixes sections with trailing #PR references.
// 3) Gracefully falls back to full Markdown rendering whenever the body is unstructured.

import type { Locale } from '@shared/locale'
import { releaseIssueUrl } from '@shared/updates'

export interface ReleasePrRef {
  number: number
  label: string
  url: string
}

export interface ReleaseItem {
  id: string
  lead: string | null
  body: string
  prs: ReleasePrRef[]
}

export interface ParsedReleaseNotes {
  mode: 'structured' | 'markdown'
  /** Localized Markdown body (narrowed to the active locale when bilingual sections exist). */
  markdown: string
  /** Optional short lead paragraph preceding structured sections. */
  intro: string | null
  features: ReleaseItem[]
  fixes: ReleaseItem[]
  /** Optional GitHub compare URL extracted from a Full Changelog line. */
  compareUrl: string | null
  /** Whether bilingual English + Chinese sections were detected in the raw body. */
  bilingual: boolean
}

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'link'; text: string; url: string }

const DETAILS_BLOCK = /<details\b[^>]*>([\s\S]*?)<\/details>/gi
const SUMMARY_TAG = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i
const CHINESE_SUMMARY = /中文|简体|更新说明|发行说明|更新日志/
const CHINESE_HEADING = /^(?:简体)?中文(?:\s*(?:更新说明|发行说明|更新日志))?$/
const ENGLISH_HEADING = /^(?:english|what changed)$/i

const FEATURE_HEADINGS = new Set([
  'highlights',
  'highlight',
  'features',
  'feature',
  'new features',
  'new',
  "what's new",
  'whats new',
  'enhancements',
  'improvements',
  'added',
  'highlights & improvements',
  'highlights and improvements',
  'features & improvements',
  'features and improvements',
  '新功能',
  '新功能与体验提升',
  '功能与体验提升',
  '新特性',
  '亮点',
  '更新亮点',
  '新增',
  '功能更新',
  '体验提升',
  '改进',
])

const FIX_HEADINGS = new Set([
  'fixes',
  'fix',
  'bug fixes',
  'bugfixes',
  'bug fix',
  'fixed',
  'resolved issues',
  '问题修复',
  '修复',
  '缺陷修复',
  '错误修复',
  '故障修复',
])

const TRAILING_IGNORED_HEADINGS = new Set([
  'contributors',
  'new contributors',
  '贡献者',
  '致谢',
  'full changelog',
  '完整变更日志',
  '完整更新日志',
])

const FENCE_LINE = /^\s*(`{3,}|~{3,})/
const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*#*$/
const BULLET_LINE = /^\s*[-*+]\s+(.+)$/
const FULL_CHANGELOG_LINE =
  /^\s*(?:\*\*|__)?(?:full changelog|完整(?:变更|更新)日志)(?:\*\*|__)?\s*[:：]\s*(.+)$/i

function normalizeHeadingKey(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/(?:[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]|\uFE0F)/gu, '')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function safeWebUrl(raw: string): string | null {
  const parsed = URL.parse(raw.trim())
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  return parsed.href
}

/** Strips a leading language marker heading such as `## 中文` or `## English` from a locale slice. */
function stripLanguageHeading(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').trim().split('\n')
  if (lines.length === 0) return ''
  const first = HEADING_LINE.exec(lines[0]!.trim())
  if (first) {
    const key = normalizeHeadingKey(first[2]!)
    if (CHINESE_HEADING.test(key) || key === 'english') {
      return lines.slice(1).join('\n').trim()
    }
  }
  return lines.join('\n').trim()
}

/**
 * Splits a release body into a locale-appropriate Markdown string when bilingual English/Chinese
 * sections exist, or returns the original Markdown untouched for single-language releases.
 */
export function selectLocaleMarkdown(
  raw: string,
  locale: Locale,
): { markdown: string; bilingual: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { markdown: '', bilingual: false }

  // Pattern 1: folded Chinese section inside `<details><summary>简体中文...</summary>...</details>`.
  let zhDetailsBlock: { start: number; end: number; content: string } | null = null
  for (const match of normalized.matchAll(DETAILS_BLOCK)) {
    const inner = match[1] ?? ''
    const summaryMatch = SUMMARY_TAG.exec(inner)
    const summaryText = summaryMatch?.[1]?.replace(/<[^>]*>/g, '').trim() ?? ''
    const innerWithoutSummary = summaryMatch
      ? `${inner.slice(0, summaryMatch.index)}${inner.slice(summaryMatch.index + summaryMatch[0].length)}`.trim()
      : inner.trim()
    const hasChineseHeading = /^#{1,4}\s+(?:简体)?中文\b/m.test(innerWithoutSummary)
    if (CHINESE_SUMMARY.test(summaryText) || hasChineseHeading) {
      zhDetailsBlock = {
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
        content: stripLanguageHeading(innerWithoutSummary),
      }
      break
    }
  }

  if (zhDetailsBlock && zhDetailsBlock.content.length > 0) {
    const outside =
      `${normalized.slice(0, zhDetailsBlock.start)}\n${normalized.slice(zhDetailsBlock.end)}`
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    if (outside.length > 0) {
      return {
        markdown: locale === 'zh-CN' ? zhDetailsBlock.content : outside,
        bilingual: true,
      }
    }
  }

  // Pattern 2: peer top-level sections (`## English` / `## What changed` alongside `## 中文`).
  const lines = normalized.split('\n')
  let inFence = false
  let fenceChar = ''
  let enStart: number | null = null
  let zhStart: number | null = null
  let zhLevel = 0
  let enLevel = 0
  const headings: Array<{ index: number; level: number; key: string }> = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = FENCE_LINE.exec(line)
    if (fence) {
      if (!inFence) {
        inFence = true
        fenceChar = fence[1]![0]!
      } else if (fence[1]![0] === fenceChar) {
        inFence = false
        fenceChar = ''
      }
      continue
    }
    if (inFence) continue
    const heading = HEADING_LINE.exec(line.trim())
    if (!heading) continue
    const level = heading[1]!.length
    const key = normalizeHeadingKey(heading[2]!)
    headings.push({ index: i, level, key })
    if (zhStart === null && CHINESE_HEADING.test(key)) {
      zhStart = i
      zhLevel = level
    } else if (enStart === null && ENGLISH_HEADING.test(key)) {
      enStart = i
      enLevel = level
    }
  }

  if (zhStart !== null && enStart !== null) {
    const endOfSection = (start: number, level: number): number => {
      for (const heading of headings) {
        if (heading.index <= start) continue
        if (heading.level <= level) return heading.index
      }
      return lines.length
    }
    const zhEnd = endOfSection(zhStart, zhLevel)
    const enEnd = endOfSection(enStart, enLevel)
    const zhText = stripLanguageHeading(lines.slice(zhStart, zhEnd).join('\n'))
    const enText = stripLanguageHeading(lines.slice(enStart, enEnd).join('\n'))
    if (zhText && enText) {
      return {
        markdown: locale === 'zh-CN' ? zhText : enText,
        bilingual: true,
      }
    }
  }

  return { markdown: normalized, bilingual: false }
}

function classifyHeading(raw: string): 'feat' | 'fix' | 'ignored' | 'other' {
  const key = normalizeHeadingKey(raw)
  if (FEATURE_HEADINGS.has(key)) return 'feat'
  if (FIX_HEADINGS.has(key)) return 'fix'
  if (TRAILING_IGNORED_HEADINGS.has(key)) return 'ignored'
  return 'other'
}

// Trailing parenthetical references like `(#3127)`, `（#3127, #3128）`, `([#3127](url))`,
// or `(#3127, thanks @user)` at the end of a bullet item.
const TRAILING_PAREN_REFS =
  /\s*[(\uFF08]((?:[^()\uFF08\uFF09]|\([^()\s]+\))+)[)\uFF09]\s*[.。]?\s*$/
const TRAILING_BARE_REF = /\s+(?:\[(#\d+)\]\((https?:\/\/[^\s)]+)\)|(#\d+))\s*[.。]?\s*$/
const PR_TOKEN = /\[#(\d+)\]\((https?:\/\/[^\s)]+)\)|#(\d+)/g

function parsePrTokens(segment: string): { refs: ReleasePrRef[]; remainder: string } {
  const refs: ReleasePrRef[] = []
  const seen = new Set<number>()
  let remainder = segment
  for (const match of segment.matchAll(PR_TOKEN)) {
    const numStr = match[1] ?? match[3]
    if (!numStr) continue
    const number = Number(numStr)
    if (!Number.isSafeInteger(number) || number <= 0 || seen.has(number)) continue
    seen.add(number)
    const explicitUrl = match[2] ? safeWebUrl(match[2]) : null
    refs.push({
      number,
      label: `#${number}`,
      url: explicitUrl ?? releaseIssueUrl(number),
    })
  }
  if (refs.length > 0) {
    remainder = segment
      .replace(PR_TOKEN, '')
      .replace(/(?:^|[,，、\s]+)(?:by|in|via)?\s*[,，、\s]*(?=$|[,，、])/gi, '')
      .replace(/^[\s,，、;；]+|[\s,，、;；]+$/g, '')
  }
  return { refs, remainder }
}

/** Extracts trailing #PR references from a bullet item and cleans up dangling punctuation. */
function extractTrailingPrs(raw: string): { text: string; prs: ReleasePrRef[] } {
  let text = raw.trim()
  const prs: ReleasePrRef[] = []
  const seen = new Set<number>()

  const append = (items: ReleasePrRef[]): void => {
    for (const item of items) {
      if (seen.has(item.number)) continue
      seen.add(item.number)
      prs.push(item)
    }
  }

  for (let pass = 0; pass < 3; pass++) {
    const paren = TRAILING_PAREN_REFS.exec(text)
    if (paren) {
      const { refs, remainder } = parsePrTokens(paren[1]!)
      if (refs.length > 0) {
        append(refs)
        const prefix = text.slice(0, paren.index).trimEnd()
        // Keep non-PR parenthetical text such as `thanks @user` when present.
        if (remainder.length > 0) {
          const open = paren[0].includes('（') ? '（' : '('
          const close = open === '（' ? '）' : ')'
          text = `${prefix} ${open}${remainder}${close}`.trim()
        } else {
          text = prefix
        }
        continue
      }
    }
    const bare = TRAILING_BARE_REF.exec(text)
    if (bare) {
      const numStr = (bare[1] ?? bare[3] ?? '').replace(/^#/, '')
      const number = Number(numStr)
      if (Number.isSafeInteger(number) && number > 0) {
        const explicitUrl = bare[2] ? safeWebUrl(bare[2]) : null
        append([
          {
            number,
            label: `#${number}`,
            url: explicitUrl ?? releaseIssueUrl(number),
          },
        ])
        text = text.slice(0, bare.index).trimEnd()
        continue
      }
    }
    break
  }

  return { text: text.trim(), prs }
}

// Leading bold title followed by a colon/dash separator (colon either inside or outside the bold).
const LEADING_BOLD =
  /^(?:\*\*|__)((?:(?!(?:\*\*|__)).)+?)(?:([:：])\s*(?:\*\*|__)|(?:\*\*|__)\s*(?:([:：])|[-–—]))\s*([\s\S]*)$/

function parseReleaseItem(raw: string, id: string): ReleaseItem {
  const { text, prs } = extractTrailingPrs(raw)
  const bold = LEADING_BOLD.exec(text)
  if (bold) {
    const lead = bold[1]!.trim()
    const body = (bold[4] ?? '').trim()
    if (lead) return { id, lead, body, prs }
  }
  return { id, lead: null, body: text, prs }
}

function extractCompareUrl(text: string): string | null {
  const mdLink = /\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/.exec(text)
  if (mdLink) return safeWebUrl(mdLink[1]!)
  const bare = /(https?:\/\/[^\s)>]+)/.exec(text)
  return bare ? safeWebUrl(bare[1]!) : null
}

/**
 * Parses a release Markdown body into either structured Highlights/Fixes sections or a plain
 * Markdown fallback, automatically applying bilingual locale selection when both locales exist.
 */
export function parseReleaseNotes(rawMarkdown: string, locale: Locale): ParsedReleaseNotes {
  const { markdown, bilingual } = selectLocaleMarkdown(rawMarkdown, locale)
  if (!markdown) {
    return {
      mode: 'markdown',
      markdown: '',
      intro: null,
      features: [],
      fixes: [],
      compareUrl: null,
      bilingual,
    }
  }

  const lines = markdown.split('\n')
  const features: ReleaseItem[] = []
  const fixes: ReleaseItem[] = []
  const introLines: string[] = []
  let section: 'none' | 'feat' | 'fix' | 'ignored' = 'none'
  let compareUrl: string | null = null
  let unstructured = false

  const appendToLast = (continuation: string): boolean => {
    const target = section === 'feat' ? features : section === 'fix' ? fixes : null
    if (!target || target.length === 0) return false
    const last = target[target.length - 1]!
    const combined = last.lead
      ? `**${last.lead}**: ${last.body} ${continuation}`.trim()
      : `${last.body} ${continuation}`.trim()
    const reparsed = parseReleaseItem(combined, last.id)
    const mergedPrs = [...last.prs]
    for (const pr of reparsed.prs) {
      if (!mergedPrs.some((existing) => existing.number === pr.number)) mergedPrs.push(pr)
    }
    target[target.length - 1] = { ...reparsed, prs: mergedPrs }
    return true
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const trimmed = rawLine.trim()

    if (FENCE_LINE.test(rawLine)) {
      unstructured = true
      break
    }

    if (!trimmed) continue

    // Ignore horizontal rules or HTML comments between sections.
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed) || /^<!--[\s\S]*-->$/.test(trimmed)) {
      continue
    }

    const changelog = FULL_CHANGELOG_LINE.exec(trimmed)
    if (changelog) {
      compareUrl = extractCompareUrl(changelog[1]!) ?? compareUrl
      continue
    }

    const heading = HEADING_LINE.exec(trimmed)
    if (heading) {
      const kind = classifyHeading(heading[2]!)
      if (kind === 'other') {
        unstructured = true
        break
      }
      section = kind
      continue
    }

    if (section === 'ignored') {
      if (!compareUrl) {
        const found = extractCompareUrl(trimmed)
        if (found && found.includes('/compare/')) compareUrl = found
      }
      continue
    }

    // Blockquotes, tables, or raw HTML inside active sections warrant full Markdown rendering.
    if (/^>/.test(trimmed) || /^\|.*\|$/.test(trimmed) || /^<[a-z]/i.test(trimmed)) {
      unstructured = true
      break
    }

    const bullet = BULLET_LINE.exec(rawLine)
    if (bullet) {
      if (section === 'feat') {
        features.push(parseReleaseItem(bullet[1]!, `feat-${features.length}`))
        continue
      }
      if (section === 'fix') {
        fixes.push(parseReleaseItem(bullet[1]!, `fix-${fixes.length}`))
        continue
      }
      // Bullets outside any standard Highlights/Fixes heading fall back to plain Markdown.
      unstructured = true
      break
    }

    // Indented continuation lines under an active bullet join that bullet; otherwise fall back.
    if ((section === 'feat' || section === 'fix') && /^\s{2,}\S/.test(rawLine)) {
      if (appendToLast(trimmed)) continue
    }

    if (section === 'none') {
      introLines.push(trimmed)
      continue
    }

    // Non-bullet prose inside a structured section falls back to full Markdown so nothing is lost.
    unstructured = true
    break
  }

  const hasStructuredItems = features.length > 0 || fixes.length > 0
  if (unstructured || !hasStructuredItems) {
    return {
      mode: 'markdown',
      markdown,
      intro: null,
      features: [],
      fixes: [],
      compareUrl: null,
      bilingual,
    }
  }

  return {
    mode: 'structured',
    markdown,
    intro: introLines.length > 0 ? introLines.join(' ') : null,
    features,
    fixes,
    compareUrl,
    bilingual,
  }
}

const INLINE_TOKEN_RE =
  /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?"'）])/g

/**
 * Safely tokenizes inline Markdown (code spans, bold, italic, links) for React rendering without
 * using raw HTML injection.
 */
export function parseInlineMarkdown(input: string): InlineToken[] {
  if (!input) return []
  const tokens: InlineToken[] = []
  let cursor = 0
  for (const match of input.matchAll(INLINE_TOKEN_RE)) {
    const start = match.index ?? 0
    if (start > cursor) {
      tokens.push({ kind: 'text', text: input.slice(cursor, start) })
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: 'code', text: match[1] })
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const url = safeWebUrl(match[3])
      if (url) tokens.push({ kind: 'link', text: match[2], url })
      else tokens.push({ kind: 'text', text: match[2] })
    } else if (match[4] !== undefined || match[5] !== undefined) {
      tokens.push({ kind: 'strong', text: (match[4] ?? match[5])! })
    } else if (match[6] !== undefined) {
      tokens.push({ kind: 'em', text: match[6] })
    } else if (match[7] !== undefined) {
      const url = safeWebUrl(match[7])
      if (url) tokens.push({ kind: 'link', text: match[7], url })
      else tokens.push({ kind: 'text', text: match[7] })
    }
    cursor = start + match[0].length
  }
  if (cursor < input.length) {
    tokens.push({ kind: 'text', text: input.slice(cursor) })
  }
  return tokens
}
