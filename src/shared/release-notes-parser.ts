// Parses GitHub Release Markdown notes into structured highlight, section, area, and PR data
// for the in-app release notes dialog and update confirmation dialog.
// Supports the structured bilingual format (`### Highlight` / `### New` / `### Improved` / `### Fixed`
// and Chinese equivalents) as well as legacy flat bullet lists with inferred categories and
// semicolon-split merged fixes. Falls back to raw Markdown when notes cannot be parsed.

import type { Locale } from './locale'
import { releaseIssueUrl } from './updates'

export type ReleaseChangeCategory = 'added' | 'improved' | 'fixed'
export type ReleaseNotesFilter = 'all' | ReleaseChangeCategory

export type ReleaseAreaId =
  | 'model-api'
  | 'agents'
  | 'settings'
  | 'remote'
  | 'updates'
  | 'harness'
  | 'appearance'
  | 'sessions'
  | 'composer'
  | 'sidebar'
  | 'overview'
  | 'bots'
  | 'routines'
  | 'workflows'
  | 'marketplace'
  | 'artifacts'
  | 'files'
  | 'browser'
  | 'terminal'
  | 'git'
  | 'import'
  | 'sync'
  | 'usage'
  | 'web-client'

export interface ReleaseHighlight {
  title: string
  line: string
}

export interface ReleasePrRef {
  number: number
  label: string
  url: string
}

export interface ReleaseItem {
  id: string
  category: ReleaseChangeCategory
  /** Product area label as written in the notes, e.g. `Model API` or `模型 API`. */
  area: string | null
  /** Canonical area identifier for icon lookup; null for unknown areas or legacy items. */
  areaId: ReleaseAreaId | null
  /** Bold entry title (present on New / Improved items and legacy titled bullets; null on Fixed). */
  lead: string | null
  /** Concise single-sentence summary used by compact views. */
  summary: string
  /** Cleaned full sentence without trailing PR references. */
  body: string
  prs: ReleasePrRef[]
}

export interface ReleaseAreaGroup {
  key: string
  label: string | null
  areaId: ReleaseAreaId | null
  items: ReleaseItem[]
}

export interface ParsedReleaseNotes {
  mode: 'structured' | 'markdown'
  /** Active locale Markdown block. */
  markdown: string
  /** Optional headline highlight block (`### Highlight` / `### 本次重点`). */
  highlight: ReleaseHighlight | null
  /** Whether structured items carry explicit area tags. */
  hasAreas: boolean
  /** Optional lead paragraph before legacy flat lists. */
  intro: string | null
  /** All structured items ordered added -> improved -> fixed. */
  items: ReleaseItem[]
  added: ReleaseItem[]
  improved: ReleaseItem[]
  fixed: ReleaseItem[]
  /** Compatibility alias for added + improved. */
  features: ReleaseItem[]
  /** Compatibility alias for fixed. */
  fixes: ReleaseItem[]
  compareUrl: string | null
  bilingual: boolean
}

export interface ReleaseCategoryCounts {
  all: number
  added: number
  improved: number
  fixed: number
}

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'link'; text: string; url: string }

export const DEFAULT_EXPANDED_RELEASE_COUNT = 2

const MAX_SUMMARY_ZH = 68
const MAX_SUMMARY_EN = 128
const MIN_SHORT_CLAUSE_ZH = 20
const MIN_SHORT_CLAUSE_EN = 38
const MAX_AREA_LENGTH = 32

const DETAILS_BLOCK = /<details\b[^>]*>([\s\S]*?)<\/details>/gi
const SUMMARY_TAG = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i
const CHINESE_SUMMARY = /中文|简体|更新说明|发行说明|更新日志/
const CHINESE_HEADING = /^(?:简体)?中文(?:\s*(?:更新说明|发行说明|更新日志))?$/
const CHINESE_SECTION_HEADING = /^(?:更新内容|变更内容|更新说明|发行说明|更新日志|主要变更)$/
const ENGLISH_HEADING = /^(?:english|what['’]?s changed|whats changed|what changed)$/i
const HORIZONTAL_RULE_LINE = /^\s*(?:---+|\*\*\*+|___+)\s*$/
const CJK_CHAR = /[\u4e00-\u9fff]/

const HIGHLIGHT_HEADINGS = new Set(['highlight', '本次重点'])

const ADDED_HEADINGS = new Set([
  'highlights',
  'features',
  'feature',
  'new features',
  'new',
  "what's new",
  'whats new',
  'added',
  '新功能',
  '新特性',
  '亮点',
  '更新亮点',
  '新增',
  '功能更新',
])

const IMPROVED_HEADINGS = new Set([
  'improvements',
  'improvement',
  'improved',
  'enhancements',
  'enhancement',
  'changed',
  'changes',
  'performance',
  'optimization',
  'optimizations',
  'polish',
  'refactor',
  '改进',
  '优化',
  '体验提升',
  '功能优化',
  '性能与体验',
  '性能优化',
  '体验优化',
  '变更',
])

const MIXED_HEADINGS = new Set([
  'highlights & improvements',
  'highlights and improvements',
  'features & improvements',
  'features and improvements',
  'what changed',
  '新功能与体验提升',
  '功能与体验提升',
  '更新内容',
  '变更内容',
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

const GENERIC_FIX_LEADS = new Set([
  ...FIX_HEADINGS,
  'other fixes',
  'misc fixes',
  '其他修复',
  '其余修复',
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

const AREA_ALIASES: Readonly<Record<string, ReleaseAreaId>> = {
  'model api': 'model-api',
  'model apis': 'model-api',
  'model provider': 'model-api',
  'model providers': 'model-api',
  '模型 api': 'model-api',
  模型api: 'model-api',
  模型服务商: 'model-api',
  agents: 'agents',
  agent: 'agents',
  智能体: 'agents',
  settings: 'settings',
  setting: 'settings',
  设置: 'settings',
  remote: 'remote',
  远程: 'remote',
  updates: 'updates',
  update: 'updates',
  更新: 'updates',
  harness: 'harness',
  harnesses: 'harness',
  appearance: 'appearance',
  外观: 'appearance',
  sessions: 'sessions',
  session: 'sessions',
  会话: 'sessions',
  composer: 'composer',
  输入框: 'composer',
  输入栏: 'composer',
  sidebar: 'sidebar',
  侧栏: 'sidebar',
  侧边栏: 'sidebar',
  overview: 'overview',
  总览: 'overview',
  bots: 'bots',
  bot: 'bots',
  routines: 'routines',
  routine: 'routines',
  定时任务: 'routines',
  workflows: 'workflows',
  workflow: 'workflows',
  工作流: 'workflows',
  marketplace: 'marketplace',
  市场: 'marketplace',
  artifacts: 'artifacts',
  artifact: 'artifacts',
  产物: 'artifacts',
  files: 'files',
  file: 'files',
  文件: 'files',
  browser: 'browser',
  浏览器: 'browser',
  terminal: 'terminal',
  终端: 'terminal',
  git: 'git',
  import: 'import',
  导入: 'import',
  sync: 'sync',
  同步: 'sync',
  云同步: 'sync',
  usage: 'usage',
  用量: 'usage',
  'web client': 'web-client',
  网页版: 'web-client',
  网页端: 'web-client',
}

const FENCE_LINE = /^\s*(`{3,}|~{3,})/
const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*#*$/
const BULLET_LINE = /^\s*[-*+]\s+(.+)$/
const FULL_CHANGELOG_LINE =
  /^\s*(?:\*\*|__)?(?:full changelog|完整(?:变更|更新)日志)(?:\*\*|__)?\s*[:：]\s*(.+)$/i

const EXPLICIT_PREFIX_RULES: readonly {
  category: ReleaseChangeCategory
  pattern: RegExp
}[] = [
  {
    category: 'added',
    pattern:
      /^(?:[[【]\s*(?:新增|新功能|new|feat|added)\s*[\]】]\s*|(?:\*\*|__)?(?:feat|new|added)(?:\([^)\n]+\))?(?:\*\*|__)?\s*[:：]\s*|(?:新增|新功能)\s*[:：]\s*)/i,
  },
  {
    category: 'improved',
    pattern:
      /^(?:[[【]\s*(?:改进|优化|提升|improved|improve|perf|enhancement|changed)\s*[\]】]\s*|(?:\*\*|__)?(?:perf|refactor|improve|improved|improvement|enhance|polish|chore)(?:\([^)\n]+\))?(?:\*\*|__)?\s*[:：]\s*|(?:改进|优化|提升)\s*[:：]\s*)/i,
  },
  {
    category: 'fixed',
    pattern:
      /^(?:[[【]\s*(?:修复|问题修复|fix|fixed|bugfix)\s*[\]】]\s*|(?:\*\*|__)?(?:fix|fixed|bugfix|hotfix)(?:\([^)\n]+\))?(?:\*\*|__)?\s*[:：]\s*|(?:修复|问题修复)\s*[:：]\s*)/i,
  },
]

const FIX_LEAD_RE =
  /修复|死锁|卡死|崩溃|报错|异常|故障|回归|失灵|乱码|泄漏|\bfix(?:es|ed|ing)?\b|\bbug(?:s)?\b|\bdeadlock\b|\bcrash(?:es)?\b|\bregression\b|\bfreeze\b|\bstall(?:ed|s)?\b|\bleak(?:s)?\b/i
const IMPROVED_LEAD_RE =
  /优化|改进|提升|精简|稳定|重构|重设计|重塑|加速|减负|统一|调整|升级|上限|性能|内存|流畅|配色|对齐|排版|切换|兼容|\bimprov(?:e|es|ed|ing|ement|ements)\b|\boptimi[sz](?:e|es|ed|ing|ation)\b|\bperf(?:ormance)?\b|\bmemory\b|\bfaster\b|\bpolish\b|\brefine(?:d|s|ment)?\b|\brebuilt\b|\bredesign(?:ed)?\b|\bunif(?:y|ied)\b|\bstreamlin(?:e|ed)\b|\bstabilit(?:y|ies)\b|\bnon-blocking\b|\blimit\b|\bpalette\b|\blayout\b|\bspacing\b/i
const ADDED_LEAD_RE =
  /新增|新建|引入|支持|接入|推出|原生|全新|内置|工具栏|收件箱|服务商|云同步|隧道|桥接|侧聊|重命名|\badd(?:s|ed|ing)?\b|\bnew\b|\bintroduc(?:e|es|ed|ing)\b|\bsupport(?:s|ed|ing)?\b|\bnative\b|\bbuilt-in\b|\boauth\b|\bbridge\b|\binbox\b|\btoolbar\b|\bproviders?\b|\bsync\b|\btunnels?\b/i

const FIX_BODY_START_RE =
  /^(?:修复|解决|修正|纠正|避免|消除|兜底|防止|抑制|系统修复|集中修复|(?:fix|fixes|fixed|resolve|resolves|resolved|prevent|prevents|guard|guards|correct|repair|restore|suppress|avoid)\b)/i
const IMPROVED_BODY_START_RE =
  /^(?:优化|改进|提升|精简|重构|重塑|围绕|池化|固定|统一|调整|降低|缩短|升级|改为|转为|自动转为|压缩|裁剪|解除|加速|保持|将|把|(?:improv(?:e|es|ed)|optimi[sz](?:e|es|ed)|polish|refine|rebuild|rebuilt|speed|reduce|trim|pool|keep|raise|convert|unify|anchor|align|move|flatten|update|upgrade|streamline|track)\b)/i
const ADDED_BODY_START_RE =
  /^(?:新增|引入|支持|接入|带来|提供|推出|补齐|构建|赋予|允许|为[^，。；]{1,24}(?:新增|接入|提供|加入|补齐)|(?:add|adds|added|introduce|introduces|introduced|support|supports|enable|enables|allow|allows|give|gives|expose|exposes|configure|bring|launch|provide|ship)\b)/i

const META_PAREN_SIGNAL =
  /#\d+|\[#\d+\]\([^)]+\)|(?:^|[\s,，、;；])(?:closes?|fixes?|part\s+of|thanks|thank\s+you)(?:\s|$)|关闭\s*#|部分回应\s*#|感谢\s*@/i
const META_PAREN_CHUNK =
  /(?:^|[\s,，、;；]+)(?:(?:closes?|fixes?|part\s+of|via|in|by|关闭|部分回应)\s+)?(?:\[#\d+\]\([^)]+\)|#\d+)(?=$|[\s,，、;；])|(?:^|[\s,，、;；]+)(?:thanks|thank\s+you|感谢)\s+@[A-Za-z0-9_-]+(?:(?:\s*[,，、&]\s*|\s+(?:and|和)\s+)@[A-Za-z0-9_-]+)*/gi
const CJK_BOUNDARY = /[\s\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/

/** Maps a release area display name (EN or ZH) to its canonical icon id, or null if unknown. */
export function resolveReleaseAreaId(raw: string): ReleaseAreaId | null {
  const key = raw.trim().replace(/\s+/g, ' ').toLowerCase()
  return AREA_ALIASES[key] ?? null
}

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

function stripLanguageHeading(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').trim().split('\n')
  if (lines.length === 0) return ''
  const first = HEADING_LINE.exec(lines[0]!.trim())
  if (first) {
    const key = normalizeHeadingKey(first[2]!)
    if (
      CHINESE_HEADING.test(key) ||
      CHINESE_SECTION_HEADING.test(key) ||
      ENGLISH_HEADING.test(key)
    ) {
      return lines.slice(1).join('\n').trim()
    }
  }
  return lines.join('\n').trim()
}

function isChineseStructuredHeading(key: string): boolean {
  if (!CJK_CHAR.test(key)) return false
  return (
    HIGHLIGHT_HEADINGS.has(key) ||
    ADDED_HEADINGS.has(key) ||
    IMPROVED_HEADINGS.has(key) ||
    FIX_HEADINGS.has(key) ||
    MIXED_HEADINGS.has(key) ||
    CHINESE_SECTION_HEADING.test(key)
  )
}

/**
 * Finds a horizontal rule (`---` / `***` / `___`) directly above `sectionStart` when only blank
 * lines and optional plain intro prose sit between the divider and `sectionStart`.
 * When `requireCjkProse` is true, any prose between the divider and `sectionStart` must contain
 * CJK characters so English closing notes before `## 中文` are never pulled into the Chinese block.
 */
function findDividerBeforeHeading(
  lines: readonly string[],
  inFenceAt: readonly boolean[],
  sectionStart: number,
  lowerBound: number,
  requireCjkProse: boolean,
): number | null {
  let sawProse = false
  let sawCjkProse = false

  for (let i = sectionStart - 1; i > lowerBound; i--) {
    if (inFenceAt[i]) return null
    const rawLine = lines[i]!
    const trimmed = rawLine.trim()
    if (!trimmed) continue

    if (HORIZONTAL_RULE_LINE.test(trimmed)) {
      if (sawProse && requireCjkProse && !sawCjkProse) return null
      return i
    }

    if (
      HEADING_LINE.test(trimmed) ||
      BULLET_LINE.test(rawLine) ||
      /^>/.test(trimmed) ||
      /^\|.*\|$/.test(trimmed) ||
      /^<[a-z]/i.test(trimmed)
    ) {
      return null
    }

    sawProse = true
    if (CJK_CHAR.test(trimmed)) sawCjkProse = true
  }

  return null
}

/** Selects the active locale block from bilingual release notes, or returns the full Markdown. */
export function selectLocaleMarkdown(
  raw: string,
  locale: Locale,
): { markdown: string; bilingual: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { markdown: '', bilingual: false }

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

  const lines = normalized.split('\n')
  const inFenceAt = new Array<boolean>(lines.length).fill(false)
  let inFence = false
  let fenceChar = ''
  let enStart: number | null = null
  let enLevel = 0
  let zhExplicitStart: number | null = null
  let zhExplicitLevel = 0
  let zhSectionStart: number | null = null
  let zhSectionLevel = 0
  const headings: Array<{ index: number; level: number; key: string }> = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = FENCE_LINE.exec(line)
    if (fence) {
      inFenceAt[i] = true
      if (!inFence) {
        inFence = true
        fenceChar = fence[1]![0]!
      } else if (fence[1]![0] === fenceChar) {
        inFence = false
        fenceChar = ''
      }
      continue
    }
    if (inFence) {
      inFenceAt[i] = true
      continue
    }
    const heading = HEADING_LINE.exec(line.trim())
    if (!heading) continue
    const level = heading[1]!.length
    const key = normalizeHeadingKey(heading[2]!)
    headings.push({ index: i, level, key })
    if (zhExplicitStart === null && CHINESE_HEADING.test(key)) {
      zhExplicitStart = i
      zhExplicitLevel = level
    } else if (zhSectionStart === null && CHINESE_SECTION_HEADING.test(key)) {
      zhSectionStart = i
      zhSectionLevel = level
    } else if (enStart === null && ENGLISH_HEADING.test(key)) {
      enStart = i
      enLevel = level
    }
  }

  const endOfSection = (
    start: number,
    level: number,
    allowChineseSectionContinuation = false,
  ): number => {
    for (const heading of headings) {
      if (heading.index <= start) continue
      if (heading.level <= level) {
        if (allowChineseSectionContinuation && CHINESE_SECTION_HEADING.test(heading.key)) {
          continue
        }
        return heading.index
      }
    }
    return lines.length
  }

  const zhStart = zhExplicitStart ?? zhSectionStart
  const zhLevel = zhExplicitStart !== null ? zhExplicitLevel : zhSectionLevel

  if (zhStart !== null && enStart !== null) {
    let enSliceStart = enStart
    let enEnd = endOfSection(enStart, enLevel)
    let zhSliceStart = zhStart
    let zhEnd = endOfSection(zhStart, zhLevel, zhExplicitStart !== null)

    if (enStart < zhStart) {
      const divider = findDividerBeforeHeading(lines, inFenceAt, zhStart, enStart, true)
      if (divider !== null) {
        enEnd = Math.min(enEnd, divider)
        zhSliceStart = divider + 1
      }
    } else {
      const divider = findDividerBeforeHeading(lines, inFenceAt, enStart, zhStart, false)
      if (divider !== null) {
        zhEnd = Math.min(zhEnd, divider)
        enSliceStart = divider + 1
      }
    }

    const zhText = stripLanguageHeading(lines.slice(zhSliceStart, zhEnd).join('\n'))
    const enText = stripLanguageHeading(lines.slice(enSliceStart, enEnd).join('\n'))
    if (zhText && enText) {
      return {
        markdown: locale === 'zh-CN' ? zhText : enText,
        bilingual: true,
      }
    }
  }

  if (enStart !== null && zhStart === null) {
    const firstZhSubHeading = headings.find(
      (heading) => heading.index > enStart! && isChineseStructuredHeading(heading.key),
    )
    if (firstZhSubHeading) {
      const divider = findDividerBeforeHeading(
        lines,
        inFenceAt,
        firstZhSubHeading.index,
        enStart,
        true,
      )
      if (divider !== null) {
        const enEnd = Math.min(endOfSection(enStart, enLevel), divider)
        const zhEnd = endOfSection(divider, enLevel, true)
        const zhText = stripLanguageHeading(lines.slice(divider + 1, zhEnd).join('\n'))
        const enText = stripLanguageHeading(lines.slice(enStart, enEnd).join('\n'))
        if (zhText && enText) {
          return {
            markdown: locale === 'zh-CN' ? zhText : enText,
            bilingual: true,
          }
        }
      }
    }
  }

  return { markdown: stripLanguageHeading(normalized), bilingual: false }
}

function classifyHeading(
  raw: string,
): ReleaseChangeCategory | 'highlight' | 'auto' | 'ignored' | 'other' {
  const key = normalizeHeadingKey(raw)
  if (HIGHLIGHT_HEADINGS.has(key)) return 'highlight'
  if (ADDED_HEADINGS.has(key)) return 'added'
  if (IMPROVED_HEADINGS.has(key)) return 'improved'
  if (FIX_HEADINGS.has(key)) return 'fixed'
  if (
    MIXED_HEADINGS.has(key) ||
    CHINESE_HEADING.test(key) ||
    CHINESE_SECTION_HEADING.test(key) ||
    ENGLISH_HEADING.test(key)
  ) {
    return 'auto'
  }
  if (TRAILING_IGNORED_HEADINGS.has(key)) return 'ignored'
  return 'other'
}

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
      .replace(META_PAREN_CHUNK, '')
      .replace(PR_TOKEN, '')
      .replace(
        /(?:^|[,，、\s]+)(?:by|in|via|closes?|fixes?|part\s+of|关闭|部分回应)?\s*[,，、\s]*(?=$|[,，、])/gi,
        '',
      )
      .replace(/^[\s,，、;；]+|[\s,，、;；]+$/g, '')
  }
  return { refs, remainder }
}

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
        if (remainder.length > 0) {
          const isFullWidth = paren[0].includes('（')
          text = (isFullWidth ? `${prefix}（${remainder}）` : `${prefix} (${remainder})`).trim()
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

function stripInlineMetadataNoise(raw: string): string {
  const cleaned = raw.replace(
    /\s*([(\uFF08])([^()\uFF08\uFF09]+)([)\uFF09])/g,
    (full, open: string, inner: string, close: string) => {
      if (!META_PAREN_SIGNAL.test(inner)) return full
      const kept = inner
        .replace(META_PAREN_CHUNK, '')
        .replace(/[#]\d+/g, '')
        .replace(/^[\s,，、;；·]+|[\s,，、;；·]+$/g, '')
        .replace(/[\s,，、;；]{2,}/g, ', ')
        .trim()
      if (!kept) return ''
      return `${open === '（' ? '（' : ' ('}${kept}${close}`
    },
  )
  return cleaned
    .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, '$1')
    .replace(/\s+#\d+\b/g, '')
    .replace(/\s+([,，、;；.。!?！？])/g, '$1')
    .replace(/([;；,，、]){2,}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function findClauseBreak(text: string, chinese: boolean): number {
  let inCode = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '`') {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    if (chinese) {
      if (ch === '。' || ch === '！' || ch === '？' || ch === '；') return i + 1
      if (
        (ch === '.' || ch === ';' || ch === '!' || ch === '?') &&
        (i + 1 === text.length || /\s/.test(text[i + 1]!))
      ) {
        return i + 1
      }
    } else if (
      (ch === '.' || ch === ';' || ch === '!' || ch === '?') &&
      (i + 1 === text.length || /\s/.test(text[i + 1]!))
    ) {
      return i + 1
    }
  }
  return -1
}

function truncateConcise(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  let cut = maxLength - 1

  const prefix = text.slice(0, cut)
  const tickCount = (prefix.match(/`/g) ?? []).length
  if (tickCount % 2 === 1) {
    const openTick = prefix.lastIndexOf('`')
    if (openTick > 8) cut = openTick
  }

  let boundary = cut
  while (
    boundary > 12 &&
    !CJK_BOUNDARY.test(text[boundary - 1]!) &&
    !CJK_BOUNDARY.test(text[boundary]!)
  ) {
    boundary--
  }
  if (boundary > 12) cut = boundary

  const nearText = text.slice(0, cut)
  const lastComma = Math.max(
    nearText.lastIndexOf('，'),
    nearText.lastIndexOf('、'),
    nearText.lastIndexOf('；'),
    nearText.lastIndexOf(', '),
  )
  if (lastComma >= Math.floor(maxLength * 0.58)) {
    cut = lastComma
  }

  return `${text.slice(0, cut).replace(/[\s,，、;；:：\-–—(（]+$/, '')}…`
}

function buildConciseSummary(rawBody: string, locale: Locale): string {
  const cleaned = stripInlineMetadataNoise(rawBody)
  if (!cleaned) return ''

  const chinese = locale === 'zh-CN' || /[\u4e00-\u9fff]/.test(cleaned)
  const maxLength = chinese ? MAX_SUMMARY_ZH : MAX_SUMMARY_EN
  const minClause = chinese ? MIN_SHORT_CLAUSE_ZH : MIN_SHORT_CLAUSE_EN

  let candidate = cleaned
  const firstBreak = findClauseBreak(cleaned, chinese)
  if (firstBreak > 0 && firstBreak < cleaned.length) {
    const firstPart = cleaned.slice(0, firstBreak).trim()
    const rest = cleaned.slice(firstBreak).trim()
    if (firstPart.length < minClause && rest.length > 0) {
      const secondBreak = findClauseBreak(rest, chinese)
      const secondPart = secondBreak > 0 ? rest.slice(0, secondBreak).trim() : rest
      const joined = chinese ? `${firstPart}${secondPart}` : `${firstPart} ${secondPart}`
      candidate = joined.length <= maxLength + 12 ? joined : firstPart
    } else {
      candidate = firstPart
    }
  }

  const trimmed = candidate.replace(/[。.;；]+$/, '').trim()
  return truncateConcise(trimmed, maxLength)
}

function stripExplicitCategoryPrefix(text: string): {
  category: ReleaseChangeCategory | null
  rest: string
} {
  for (const rule of EXPLICIT_PREFIX_RULES) {
    const match = rule.pattern.exec(text)
    if (match) {
      const rest = text.slice(match[0].length).trim()
      if (rest.length > 0) return { category: rule.category, rest }
    }
  }
  return { category: null, rest: text }
}

function inferItemCategory(
  sectionCategory: ReleaseChangeCategory | 'auto',
  explicitCategory: ReleaseChangeCategory | null,
  lead: string | null,
  body: string,
): ReleaseChangeCategory {
  if (explicitCategory) return explicitCategory
  if (sectionCategory !== 'auto') return sectionCategory

  if (lead) {
    if (FIX_LEAD_RE.test(lead) && !/^(?:新增|新功能|add|new|introduce)\b/i.test(lead)) {
      return 'fixed'
    }
    if (IMPROVED_LEAD_RE.test(lead) && !/^(?:新增|新功能|new\s+)/i.test(lead)) {
      return 'improved'
    }
    if (ADDED_LEAD_RE.test(lead)) {
      return 'added'
    }
  }

  const probe = (body || lead || '').trim()
  if (FIX_BODY_START_RE.test(probe)) return 'fixed'
  if (IMPROVED_BODY_START_RE.test(probe)) return 'improved'
  if (ADDED_BODY_START_RE.test(probe)) return 'added'

  if (!lead && FIX_LEAD_RE.test(probe)) return 'fixed'
  if (ADDED_LEAD_RE.test(probe) && !IMPROVED_LEAD_RE.test(probe)) return 'added'
  return 'improved'
}

// Structured area tag: `**Area** rest` (followed by whitespace, never `:`, `：`, or a dash).
const LEADING_AREA = /^(?:\*\*|__)((?:(?!(?:\*\*|__)).)+?)(?:\*\*|__)\s+([\s\S]+)$/
// Legacy bold title followed by colon or dash (inside or outside the bold wrapper).
const LEADING_BOLD =
  /^(?:\*\*|__)((?:(?!(?:\*\*|__)).)+?)(?:([:：])\s*(?:\*\*|__)|(?:\*\*|__)\s*(?:([:：])|[-–—]))\s*([\s\S]*)$/

function extractLeadingArea(
  text: string,
  sectionCategory: ReleaseChangeCategory | 'auto',
): { area: string; areaId: ReleaseAreaId | null; rest: string } | null {
  if (sectionCategory === 'auto') return null
  if (LEADING_BOLD.test(text)) return null
  const match = LEADING_AREA.exec(text)
  if (!match) return null
  const candidate = match[1]!.trim()
  const rest = match[2]!.trim()
  if (!candidate || !rest) return null
  if (candidate.length > MAX_AREA_LENGTH) return null
  if (/[:：.。!！?？]$/.test(candidate)) return null
  if (/^[-–—:：]/.test(rest)) return null
  return {
    area: candidate,
    areaId: resolveReleaseAreaId(candidate),
    rest,
  }
}

/** Splits `Entry name: one sentence` at the first colon outside backticks and URLs. */
function splitEntryTitleAndSentence(text: string): { lead: string | null; sentence: string } {
  let inCode = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '`') {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    if (ch === '：') {
      const lead = stripOuterBold(text.slice(0, i).trim())
      const sentence = text.slice(i + 1).trim()
      if (lead && sentence) return { lead, sentence }
      return { lead: null, sentence: text }
    }
    if (ch === ':') {
      const next = text[i + 1]
      // Skip protocol colons like `https://` and non-whitespace colons like `12:30`.
      if (next !== ' ' && next !== '\t') continue
      const lead = stripOuterBold(text.slice(0, i).trim())
      const sentence = text.slice(i + 1).trim()
      if (lead && sentence) return { lead, sentence }
      return { lead: null, sentence: text }
    }
  }
  return { lead: null, sentence: text }
}

function stripOuterBold(text: string): string {
  const match = /^(?:\*\*|__)([\s\S]+?)(?:\*\*|__)$/.exec(text.trim())
  return match ? match[1]!.trim() : text.trim()
}

/** Splits merged fix clauses at `;` / `；`, ignoring semicolons inside code spans or parentheses. */
function splitSemicolonClauses(text: string): string[] {
  const parts: string[] = []
  let inCode = false
  let parenDepth = 0
  let bracketDepth = 0
  let start = 0

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '`') {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    if (ch === '(' || ch === '（') {
      parenDepth += 1
      continue
    }
    if ((ch === ')' || ch === '）') && parenDepth > 0) {
      parenDepth -= 1
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      continue
    }
    if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1
      continue
    }
    if ((ch === ';' || ch === '；') && parenDepth === 0 && bracketDepth === 0) {
      const clause = text.slice(start, i).trim()
      if (clause) parts.push(clause)
      start = i + 1
    }
  }

  const tail = text.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

function isGenericFixLead(lead: string | null): boolean {
  if (!lead) return false
  return GENERIC_FIX_LEADS.has(normalizeHeadingKey(lead))
}

function cleanSentence(raw: string): string {
  return stripInlineMetadataNoise(raw)
    .replace(/[。.;；]+$/, '')
    .trim()
}

function parseBulletItems(
  raw: string,
  baseId: string,
  sectionCategory: ReleaseChangeCategory | 'auto',
  locale: Locale,
): ReleaseItem[] {
  const areaPrefix = extractLeadingArea(raw.trim(), sectionCategory)
  if (areaPrefix && sectionCategory !== 'auto') {
    const { text: withoutPrs, prs } = extractTrailingPrs(areaPrefix.rest)
    if (sectionCategory === 'fixed') {
      const body = stripInlineMetadataNoise(withoutPrs)
      return [
        {
          id: baseId,
          category: 'fixed',
          area: areaPrefix.area,
          areaId: areaPrefix.areaId,
          lead: null,
          summary: buildConciseSummary(body, locale),
          body,
          prs,
        },
      ]
    }
    const { lead, sentence } = splitEntryTitleAndSentence(withoutPrs)
    const cleanLead = lead ? stripInlineMetadataNoise(lead) : null
    const body = stripInlineMetadataNoise(sentence)
    return [
      {
        id: baseId,
        category: sectionCategory,
        area: areaPrefix.area,
        areaId: areaPrefix.areaId,
        lead: cleanLead,
        summary: buildConciseSummary(body, locale),
        body,
        prs,
      },
    ]
  }

  // Legacy path: preserve explicit prefix / bold lead / inferred category, and split merged fixes.
  const trimmed = raw.trim()
  const { category: explicitCategory, rest: afterPrefix } = stripExplicitCategoryPrefix(trimmed)
  const bold = LEADING_BOLD.exec(afterPrefix)

  let lead: string | null = null
  let rawBody = afterPrefix
  if (bold) {
    const extractedLead = bold[1]!.trim()
    const extractedBody = (bold[4] ?? '').trim()
    if (extractedLead) {
      lead = stripInlineMetadataNoise(extractedLead)
      rawBody = extractedBody
    }
  }

  let finalExplicit = explicitCategory
  if (lead && !finalExplicit) {
    const innerPrefix = stripExplicitCategoryPrefix(lead)
    if (innerPrefix.category) {
      finalExplicit = innerPrefix.category
      lead = innerPrefix.rest
    }
  }

  const probe = extractTrailingPrs(rawBody).text
  const category = inferItemCategory(sectionCategory, finalExplicit, lead, probe)
  const genericFix = category === 'fixed' && (lead === null || isGenericFixLead(lead))

  if (genericFix) {
    const clauses = splitSemicolonClauses(rawBody)
    if (clauses.length > 1) {
      return clauses.map((clause, index) => {
        const { text: clauseText, prs } = extractTrailingPrs(clause)
        const cleaned = cleanSentence(clauseText)
        return {
          id: `${baseId}-${index}`,
          category: 'fixed',
          area: null,
          areaId: null,
          lead: null,
          summary: buildConciseSummary(cleaned, locale),
          body: cleaned,
          prs,
        }
      })
    }
  }

  const { text: withoutPrs, prs } = extractTrailingPrs(rawBody)
  const effectiveLead = genericFix ? null : lead
  const body = stripInlineMetadataNoise(withoutPrs)
  return [
    {
      id: baseId,
      category,
      area: null,
      areaId: null,
      lead: effectiveLead,
      summary: buildConciseSummary(body, locale),
      body,
      prs,
    },
  ]
}

function parseHighlightLines(lines: readonly string[]): ReleaseHighlight | null {
  if (lines.length === 0) return null
  const first = lines[0]!.trim()
  const boldInline = LEADING_BOLD.exec(first)
  if (boldInline) {
    const title = stripInlineMetadataNoise(boldInline[1]!.trim())
    const restParts = [boldInline[4]?.trim() ?? '', ...lines.slice(1).map((l) => l.trim())].filter(
      Boolean,
    )
    const line = stripInlineMetadataNoise(restParts.join(' '))
    return title ? { title, line } : null
  }
  const title = stripInlineMetadataNoise(stripOuterBold(first))
  if (!title) return null
  const line = stripInlineMetadataNoise(
    lines
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' '),
  )
  return { title, line }
}

function extractCompareUrl(text: string): string | null {
  const mdLink = /\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/.exec(text)
  if (mdLink) return safeWebUrl(mdLink[1]!)
  const bare = /(https?:\/\/[^\s)>]+)/.exec(text)
  return bare ? safeWebUrl(bare[1]!) : null
}

/**
 * Groups items within a section by area while preserving first-seen area order.
 * Items without an area stay as individual ungrouped rows.
 */
export function groupReleaseItemsByArea(items: readonly ReleaseItem[]): ReleaseAreaGroup[] {
  const groups: ReleaseAreaGroup[] = []
  const byKey = new Map<string, ReleaseAreaGroup>()

  for (const item of items) {
    if (!item.area) {
      groups.push({ key: item.id, label: null, areaId: null, items: [item] })
      continue
    }
    const key = item.areaId ?? `area:${item.area.trim().replace(/\s+/g, ' ').toLowerCase()}`
    const existing = byKey.get(key)
    if (existing) {
      existing.items.push(item)
    } else {
      const group: ReleaseAreaGroup = {
        key,
        label: item.area,
        areaId: item.areaId,
        items: [item],
      }
      byKey.set(key, group)
      groups.push(group)
    }
  }

  return groups
}

/**
 * Parses a single release's Markdown body into structured highlight + New / Improved / Fixed data,
 * falling back to raw Markdown when notes cannot be parsed into structured items.
 */
export function parseReleaseNotes(rawMarkdown: string, locale: Locale): ParsedReleaseNotes {
  const { markdown, bilingual } = selectLocaleMarkdown(rawMarkdown, locale)
  if (!markdown) {
    return {
      mode: 'markdown',
      markdown: '',
      highlight: null,
      hasAreas: false,
      intro: null,
      items: [],
      added: [],
      improved: [],
      fixed: [],
      features: [],
      fixes: [],
      compareUrl: null,
      bilingual,
    }
  }

  const lines = markdown.split('\n')
  const rawBullets: Array<{
    sectionCategory: ReleaseChangeCategory | 'auto'
    rawLine: string
  }> = []
  const highlightLines: string[] = []
  const introLines: string[] = []
  let section: 'none' | 'highlight' | ReleaseChangeCategory | 'auto' | 'ignored' = 'none'
  let compareUrl: string | null = null
  let unstructured = false

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const trimmed = rawLine.trim()

    if (FENCE_LINE.test(rawLine)) {
      unstructured = true
      break
    }

    if (!trimmed) continue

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

    if (/^>/.test(trimmed) || /^\|.*\|$/.test(trimmed) || /^<[a-z]/i.test(trimmed)) {
      unstructured = true
      break
    }

    const bullet = BULLET_LINE.exec(rawLine)
    if (bullet) {
      const itemSection: ReleaseChangeCategory | 'auto' =
        section === 'none' ? 'auto' : section === 'highlight' ? 'added' : section
      rawBullets.push({ sectionCategory: itemSection, rawLine: bullet[1]! })
      continue
    }

    if (section === 'highlight') {
      highlightLines.push(trimmed)
      continue
    }

    if (rawBullets.length > 0 && /^\s{2,}\S/.test(rawLine)) {
      const last = rawBullets[rawBullets.length - 1]!
      last.rawLine = `${last.rawLine} ${trimmed}`.trim()
      continue
    }

    if (
      (section === 'none' || section === 'auto') &&
      rawBullets.length === 0 &&
      highlightLines.length === 0
    ) {
      introLines.push(trimmed)
      continue
    }

    unstructured = true
    break
  }

  const highlight = parseHighlightLines(highlightLines)

  if (unstructured || (rawBullets.length === 0 && !highlight)) {
    return {
      mode: 'markdown',
      markdown,
      highlight: null,
      hasAreas: false,
      intro: null,
      items: [],
      added: [],
      improved: [],
      fixed: [],
      features: [],
      fixes: [],
      compareUrl: null,
      bilingual,
    }
  }

  const added: ReleaseItem[] = []
  const improved: ReleaseItem[] = []
  const fixed: ReleaseItem[] = []

  for (let i = 0; i < rawBullets.length; i++) {
    const entry = rawBullets[i]!
    const parsedList = parseBulletItems(entry.rawLine, `item-${i}`, entry.sectionCategory, locale)
    for (const item of parsedList) {
      if (!item.body && !item.lead) continue
      if (item.category === 'added') {
        added.push({ ...item, id: `added-${added.length}` })
      } else if (item.category === 'improved') {
        improved.push({ ...item, id: `improved-${improved.length}` })
      } else {
        fixed.push({ ...item, id: `fixed-${fixed.length}` })
      }
    }
  }

  const items = [...added, ...improved, ...fixed]
  if (items.length === 0 && !highlight) {
    return {
      mode: 'markdown',
      markdown,
      highlight: null,
      hasAreas: false,
      intro: null,
      items: [],
      added: [],
      improved: [],
      fixed: [],
      features: [],
      fixes: [],
      compareUrl: null,
      bilingual,
    }
  }

  const hasAreas = items.some((item) => item.area !== null)
  const rawIntro = introLines.length > 0 ? introLines.join(' ') : null

  return {
    mode: 'structured',
    markdown,
    highlight,
    hasAreas,
    intro: rawIntro ? buildConciseSummary(rawIntro, locale) : null,
    items,
    added,
    improved,
    fixed,
    features: [...added, ...improved],
    fixes: fixed,
    compareUrl,
    bilingual,
  }
}

export function parseFallbackHighlights(
  highlights: readonly string[],
  locale: Locale,
): ReleaseItem[] {
  const added: ReleaseItem[] = []
  const improved: ReleaseItem[] = []
  const fixed: ReleaseItem[] = []
  for (let i = 0; i < highlights.length; i++) {
    const raw = highlights[i]?.trim()
    if (!raw) continue
    for (const item of parseBulletItems(raw, `fallback-${i}`, 'auto', locale)) {
      if (item.category === 'added') added.push({ ...item, id: `fallback-added-${added.length}` })
      else if (item.category === 'improved') {
        improved.push({ ...item, id: `fallback-improved-${improved.length}` })
      } else {
        fixed.push({ ...item, id: `fallback-fixed-${fixed.length}` })
      }
    }
  }
  return [...added, ...improved, ...fixed]
}

export function activeReleaseLocale(language: string): Locale {
  return language.startsWith('zh') ? 'zh-CN' : 'en'
}

export function formatReleasePublishedDate(
  publishedAt: string | null,
  locale: Locale,
  short = false,
): string | null {
  if (!publishedAt) return null
  const date = new Date(publishedAt)
  if (Number.isNaN(date.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: short ? 'short' : 'long',
      day: 'numeric',
    }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

/** Compact release date for the dialog eyebrow (`12月12日` / `Dec 12`, with year if not current year). */
export function formatReleaseEyebrowDate(
  publishedAt: string | null,
  locale: Locale,
  now: Date = new Date(),
): string | null {
  if (!publishedAt) return null
  const date = new Date(publishedAt)
  if (Number.isNaN(date.getTime())) return null
  const sameYear = date.getFullYear() === now.getFullYear()
  try {
    return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
      ...(sameYear ? {} : { year: 'numeric' }),
      month: 'short',
      day: 'numeric',
    }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

export function defaultExpandedVersions(
  versions: readonly string[],
  defaultCount = DEFAULT_EXPANDED_RELEASE_COUNT,
): Set<string> {
  const limit = Math.max(1, defaultCount)
  return new Set(versions.slice(0, limit))
}

export function countReleaseCategories(
  parsedList: readonly ParsedReleaseNotes[],
): ReleaseCategoryCounts {
  let added = 0
  let improved = 0
  let fixed = 0
  for (const parsed of parsedList) {
    if (parsed.mode !== 'structured') continue
    added += parsed.added.length
    improved += parsed.improved.length
    fixed += parsed.fixed.length
  }
  return {
    all: added + improved + fixed,
    added,
    improved,
    fixed,
  }
}

export function filterParsedItems(
  parsed: ParsedReleaseNotes,
  filter: ReleaseNotesFilter,
): ReleaseItem[] {
  if (parsed.mode !== 'structured') return []
  switch (filter) {
    case 'added':
      return parsed.added
    case 'improved':
      return parsed.improved
    case 'fixed':
      return parsed.fixed
    default:
      return parsed.items
  }
}

const INLINE_TOKEN_RE =
  /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?"'）])/g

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
