// 解析 GitHub Release Markdown 说明，供应用内更新弹窗与更新日志详情弹窗使用：
// 1) 双语发布说明自动匹配当前语言（支持 `<details>` 折叠中文及同级 `## What changed` / `## 中文`）。
// 2) 将更新要点分层归类为「新增 / 改进 / 修复」（added / improved / fixed），兼容显式分节与 Kettu 真实无子标题双语格式。
// 3) 清洗 PR 编号、关闭引用与贡献者致谢，为应用内视图生成一句话精简摘要；非结构化内容自动回退至 Markdown 渲染。

import type { Locale } from '@shared/locale'
import { releaseIssueUrl } from '@shared/updates'

export type ReleaseChangeCategory = 'added' | 'improved' | 'fixed'
export type ReleaseNotesFilter = 'all' | ReleaseChangeCategory

export interface ReleasePrRef {
  number: number
  label: string
  url: string
}

export interface ReleaseItem {
  id: string
  /** 精简标签分类：新增 / 改进 / 修复。 */
  category: ReleaseChangeCategory
  /** 粗体前缀标题（如存在）。 */
  lead: string | null
  /** 面向应用内快速浏览的一句话精简摘要（已移除冗长 PR/致谢与次要技术细节）。 */
  summary: string
  /** 去除末尾 PR 后的正文内容。 */
  body: string
  prs: ReleasePrRef[]
}

export interface ParsedReleaseNotes {
  mode: 'structured' | 'markdown'
  /** 按当前语言筛选后的 Markdown 原文。 */
  markdown: string
  /** 结构化列表前的可选导语段落。 */
  intro: string | null
  /** 按「新增 -> 改进 -> 修复」顺序组织的全部结构化条目。 */
  items: ReleaseItem[]
  /** 「新增」条目列表。 */
  added: ReleaseItem[]
  /** 「改进」条目列表。 */
  improved: ReleaseItem[]
  /** 「修复」条目列表。 */
  fixed: ReleaseItem[]
  /** 兼容保留：新增与改进合集。 */
  features: ReleaseItem[]
  /** 兼容保留：修复条目合集。 */
  fixes: ReleaseItem[]
  /** 从 Full Changelog 行提取的 GitHub Compare 外链（如存在）。 */
  compareUrl: string | null
  /** 原始正文中是否检测到中英双语区块。 */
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

/** 跨版本区间视图默认展开的最新版本数量，其余较早版本默认折叠。 */
export const DEFAULT_EXPANDED_RELEASE_COUNT = 2

/** 精简摘要字数上限（中文偏紧凑，英文按词边界适度放宽）。 */
const MAX_SUMMARY_ZH = 68
const MAX_SUMMARY_EN = 128
const MIN_SHORT_CLAUSE_ZH = 20
const MIN_SHORT_CLAUSE_EN = 38

const DETAILS_BLOCK = /<details\b[^>]*>([\s\S]*?)<\/details>/gi
const SUMMARY_TAG = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i
const CHINESE_SUMMARY = /中文|简体|更新说明|发行说明|更新日志/
const CHINESE_HEADING = /^(?:简体)?中文(?:\s*(?:更新说明|发行说明|更新日志))?$/
const ENGLISH_HEADING = /^(?:english|what changed)$/i

const ADDED_HEADINGS = new Set([
  'highlights',
  'highlight',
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

// 显式条目分类前缀（如 `feat(ui): `、`[新增] `、`【修复】`、`改进：` 等）。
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

// Lead 标题与正文首句动词启发式规则（用于混合分节或无子标题列表）。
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

// 括号内属于 PR/Issue/关闭/贡献者致谢元数据特征（仅用于识别应清洗的元信息括号）。
const META_PAREN_SIGNAL =
  /#\d+|\[#\d+\]\([^)]+\)|(?:^|[\s,，、;；])(?:closes?|fixes?|part\s+of|thanks|thank\s+you)(?:\s|$)|关闭\s*#|部分回应\s*#|感谢\s*@/i
const META_PAREN_CHUNK =
  /(?:^|[\s,，、;；]+)(?:(?:closes?|fixes?|part\s+of|via|in|by|关闭|部分回应)\s+)?(?:\[#\d+\]\([^)]+\)|#\d+)(?=$|[\s,，、;；])|(?:^|[\s,，、;；]+)(?:thanks|thank\s+you|感谢)\s+@[A-Za-z0-9_-]+(?:(?:\s*[,，、&]\s*|\s+(?:and|和)\s+)@[A-Za-z0-9_-]+)*/gi
const CJK_BOUNDARY = /[\s\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/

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

/** 剥离语言分节起始标题（如 `## 中文`、`## English`、`## What changed`）。 */
function stripLanguageHeading(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').trim().split('\n')
  if (lines.length === 0) return ''
  const first = HEADING_LINE.exec(lines[0]!.trim())
  if (first) {
    const key = normalizeHeadingKey(first[2]!)
    if (CHINESE_HEADING.test(key) || ENGLISH_HEADING.test(key)) {
      return lines.slice(1).join('\n').trim()
    }
  }
  return lines.join('\n').trim()
}

/**
 * 在检测到中英双语发布说明时按当前语言截取对应部分，否则返回规范化后的原 Markdown。
 */
export function selectLocaleMarkdown(
  raw: string,
  locale: Locale,
): { markdown: string; bilingual: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { markdown: '', bilingual: false }

  // 模式 1：`<details><summary>简体中文...</summary>...</details>` 折叠中文块。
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

  // 模式 2：同级双语标题（`## What changed` / `## English` 与 `## 中文` 并列）。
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

function classifyHeading(raw: string): ReleaseChangeCategory | 'auto' | 'ignored' | 'other' {
  const key = normalizeHeadingKey(raw)
  if (ADDED_HEADINGS.has(key)) return 'added'
  if (IMPROVED_HEADINGS.has(key)) return 'improved'
  if (FIX_HEADINGS.has(key)) return 'fixed'
  if (MIXED_HEADINGS.has(key)) return 'auto'
  if (TRAILING_IGNORED_HEADINGS.has(key)) return 'ignored'
  return 'other'
}

// 末尾括注 PR 引用（如 `(#3127)`、`（#3127、#3128，感谢 @user）`、`([#3127](url))`）。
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

/** 提取并移除条目末尾的 #PR 引用，保留有意义的非 PR 括号注释。 */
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

/** 清理行内嵌入的 PR 编号、关闭引用及贡献者致谢括号，保留功能说明类括号。 */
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

/** 查找第一处自然句末或分号分隔位置（忽略版本号与 `foo.bar()` 点号）。 */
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

/** 按自然词/标点边界安全截断，且绝不截断未闭合的反引号行内代码。 */
function truncateConcise(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  let cut = maxLength - 1

  // 避免在反引号代码片段中间截断导致行内样式破坏。
  const prefix = text.slice(0, cut)
  const tickCount = (prefix.match(/`/g) ?? []).length
  if (tickCount % 2 === 1) {
    const openTick = prefix.lastIndexOf('`')
    if (openTick > 8) cut = openTick
  }

  // 回退到最近的空格或 CJK 字符边界。
  let boundary = cut
  while (
    boundary > 12 &&
    !CJK_BOUNDARY.test(text[boundary - 1]!) &&
    !CJK_BOUNDARY.test(text[boundary]!)
  ) {
    boundary--
  }
  if (boundary > 12) cut = boundary

  // 如果切点前不远处有逗号/顿号/分号，优先贴齐标点让句意更自然。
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

/**
 * 将较长的 GitHub Release 描述提炼为应用内易读的一句话精简摘要。
 */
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

  // 去掉列表项末尾多余句号/分号，截断超长部分。
  const trimmed = candidate.replace(/[。.;；]+$/, '').trim()
  const truncated = truncateConcise(trimmed, maxLength)
  // 若从多句长段落精简为单分句且原本以分号衔接其他要点，保留干净句意不加冗余省略号，
  // 但若单句本身超长被裁切，truncateConcise 已自动补上 `…`。
  return truncated
}

/** 识别显式前缀并剥离（若存在）。 */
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

/** 结合分节上下文、显式前缀、Lead 标题与正文首动词判定要点归属类别。 */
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

  // 兜底检查正文整体修复词频（例如无 lead 且直接描述修复的问题）。
  if (!lead && FIX_LEAD_RE.test(probe)) return 'fixed'
  if (ADDED_LEAD_RE.test(probe) && !IMPROVED_LEAD_RE.test(probe)) return 'added'
  return 'improved'
}

// 粗体前缀标题 + 冒号/破折号分隔（兼容冒号位于粗体内部或外部）。
const LEADING_BOLD =
  /^(?:\*\*|__)((?:(?!(?:\*\*|__)).)+?)(?:([:：])\s*(?:\*\*|__)|(?:\*\*|__)\s*(?:([:：])|[-–—]))\s*([\s\S]*)$/

function parseReleaseItem(
  raw: string,
  id: string,
  sectionCategory: ReleaseChangeCategory | 'auto',
  locale: Locale,
): ReleaseItem {
  const { text: withoutPrs, prs } = extractTrailingPrs(raw)
  const { category: explicitCategory, rest } = stripExplicitCategoryPrefix(withoutPrs)
  const bold = LEADING_BOLD.exec(rest)

  let lead: string | null = null
  let body = rest
  if (bold) {
    const extractedLead = bold[1]!.trim()
    const extractedBody = (bold[4] ?? '').trim()
    if (extractedLead) {
      lead = stripInlineMetadataNoise(extractedLead)
      body = extractedBody
    }
  }

  // 若 lead 内部自身带有 `[修复]` 等前缀，进一步识别并清理。
  let finalExplicit = explicitCategory
  if (lead && !finalExplicit) {
    const innerPrefix = stripExplicitCategoryPrefix(lead)
    if (innerPrefix.category) {
      finalExplicit = innerPrefix.category
      lead = innerPrefix.rest
    }
  }

  const category = inferItemCategory(sectionCategory, finalExplicit, lead, body)
  const summary = buildConciseSummary(body, locale)

  return {
    id,
    category,
    lead,
    summary,
    body,
    prs,
  }
}

function extractCompareUrl(text: string): string | null {
  const mdLink = /\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/.exec(text)
  if (mdLink) return safeWebUrl(mdLink[1]!)
  const bare = /(https?:\/\/[^\s)>]+)/.exec(text)
  return bare ? safeWebUrl(bare[1]!) : null
}

/**
 * 解析单版本 Release Markdown 正文：
 * - 自动按当前语言选择双语段落；
 * - 提取「新增 / 改进 / 修复」三层结构化精简要点；
 * - 当正文包含代码块、表格或非标准结构且无有效要点时，优雅回退为完整 Markdown 渲染。
 */
export function parseReleaseNotes(rawMarkdown: string, locale: Locale): ParsedReleaseNotes {
  const { markdown, bilingual } = selectLocaleMarkdown(rawMarkdown, locale)
  if (!markdown) {
    return {
      mode: 'markdown',
      markdown: '',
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
  const parsedEntries: Array<{
    item: ReleaseItem
    sectionCategory: ReleaseChangeCategory | 'auto'
    rawLine: string
  }> = []
  const introLines: string[] = []
  let section: 'none' | ReleaseChangeCategory | 'auto' | 'ignored' = 'none'
  let compareUrl: string | null = null
  let unstructured = false

  const appendToLast = (continuation: string): boolean => {
    const last = parsedEntries[parsedEntries.length - 1]
    if (!last) return false
    const combinedRaw = `${last.rawLine} ${continuation}`.trim()
    const reparsed = parseReleaseItem(combinedRaw, last.item.id, last.sectionCategory, locale)
    const mergedPrs = [...last.item.prs]
    for (const pr of reparsed.prs) {
      if (!mergedPrs.some((existing) => existing.number === pr.number)) mergedPrs.push(pr)
    }
    parsedEntries[parsedEntries.length - 1] = {
      ...last,
      rawLine: combinedRaw,
      item: { ...reparsed, prs: mergedPrs },
    }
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

    // 忽略分割线与 HTML 注释。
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

    // 引用块、表格或原生 HTML 标签保留给完整 Markdown 渲染器。
    if (/^>/.test(trimmed) || /^\|.*\|$/.test(trimmed) || /^<[a-z]/i.test(trimmed)) {
      unstructured = true
      break
    }

    const bullet = BULLET_LINE.exec(rawLine)
    if (bullet) {
      // Kettu 真实双语发布说明在剥离 `## What changed` / `## 中文` 后直接呈现列表，归入 `auto` 智能分类。
      const itemSection: ReleaseChangeCategory | 'auto' = section === 'none' ? 'auto' : section
      const item = parseReleaseItem(bullet[1]!, `item-${parsedEntries.length}`, itemSection, locale)
      parsedEntries.push({ item, sectionCategory: itemSection, rawLine: bullet[1]! })
      continue
    }

    // 列表项的缩进续行合并到上一条要点。
    if (parsedEntries.length > 0 && /^\s{2,}\S/.test(rawLine)) {
      if (appendToLast(trimmed)) continue
    }

    if (section === 'none' && parsedEntries.length === 0) {
      introLines.push(trimmed)
      continue
    }

    // 列表后出现非列表散文说明正文不规则，回退完整 Markdown 渲染。
    unstructured = true
    break
  }

  if (unstructured || parsedEntries.length === 0) {
    return {
      mode: 'markdown',
      markdown,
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

  for (const { item } of parsedEntries) {
    if (item.category === 'added') {
      added.push({ ...item, id: `added-${added.length}` })
    } else if (item.category === 'improved') {
      improved.push({ ...item, id: `improved-${improved.length}` })
    } else {
      fixed.push({ ...item, id: `fixed-${fixed.length}` })
    }
  }

  const items = [...added, ...improved, ...fixed]
  const rawIntro = introLines.length > 0 ? introLines.join(' ') : null

  return {
    mode: 'structured',
    markdown,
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

/**
 * 将 `UpdateState` 中随已下载状态附带的单版本纯文本 highlights 转换为带标签分类的兜底条目，
 * 确保更新弹窗离线或区间日志尚未返回时即可即时展示分层摘要。
 */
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
    const item = parseReleaseItem(raw, `fallback-${i}`, 'auto', locale)
    if (item.category === 'added') added.push({ ...item, id: `fallback-added-${added.length}` })
    else if (item.category === 'improved') {
      improved.push({ ...item, id: `fallback-improved-${improved.length}` })
    } else {
      fixed.push({ ...item, id: `fallback-fixed-${fixed.length}` })
    }
  }
  return [...added, ...improved, ...fixed]
}

/** 将 i18next 语言标识归一化为解析器使用的双语 Locale。 */
export function activeReleaseLocale(language: string): Locale {
  return language.startsWith('zh') ? 'zh-CN' : 'en'
}

/** 格式化 GitHub Release 的 ISO 发布时间为当前语言易读日期。 */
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

/** 计算区间视图中默认展开的版本号集合：默认展开最新 1~2 版，其余较早版本默认折叠。 */
export function defaultExpandedVersions(
  versions: readonly string[],
  defaultCount = DEFAULT_EXPANDED_RELEASE_COUNT,
): Set<string> {
  const limit = Math.max(1, defaultCount)
  return new Set(versions.slice(0, limit))
}

/** 汇总多版本区间内「全部 / 新增 / 改进 / 修复」条目总数。 */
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

/** 按选定筛选项过滤单个已解析版本的要点列表。 */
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

/**
 * 安全解析行内 Markdown（行内代码、粗体、斜体、外链）为 React Token，杜绝原始 HTML 注入。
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
