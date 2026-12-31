// Pure Marketplace Discover logic: publisher display names, skill scenario mapping,
// relevance-ranked search scoring, and case-insensitive match highlighting.

import type { CatalogServer, MarketCatalog, MarketSearch, SkillCategory } from './marketplace'
import type { MarketDirectorySort, PublishableKind } from './market-publish'

export type DiscoverSearchKind =
  'all' | 'plugins' | 'skills' | 'mcp' | 'workflow' | 'templates' | 'themes'

export const DISCOVER_SEARCH_KINDS: readonly Exclude<DiscoverSearchKind, 'all'>[] = [
  'plugins',
  'skills',
  'mcp',
  'workflow',
  'templates',
  'themes',
]

export type SortableMarketCategory = Exclude<DiscoverSearchKind, 'all'>

export const SORTABLE_MARKET_CATEGORIES: readonly SortableMarketCategory[] = DISCOVER_SEARCH_KINDS

export type SkillScenario = 'docs' | 'frontend' | 'backend' | 'mobile' | 'dev' | 'security'

export const SKILL_SCENARIO_ORDER: readonly SkillScenario[] = [
  'docs',
  'frontend',
  'backend',
  'mobile',
  'dev',
  'security',
]

export type CatalogSort = 'popular' | 'tips' | 'recent' | 'az'

export const CATALOG_SORT_ORDER: readonly CatalogSort[] = ['popular', 'tips', 'recent', 'az']

export type SkillSort = CatalogSort

/** Validates a stored category sort value, falling back to `'popular'`. */
export function parseCatalogSort(value: unknown): CatalogSort {
  return CATALOG_SORT_ORDER.find((sort) => sort === value) ?? 'popular'
}

/** Normalizes a persisted per-category sort map, keeping each category independent. */
export function parseCategorySortPrefs(raw: unknown): Record<SortableMarketCategory, CatalogSort> {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    plugins: parseCatalogSort(source.plugins),
    skills: parseCatalogSort(source.skills),
    mcp: parseCatalogSort(source.mcp),
    workflow: parseCatalogSort(source.workflow),
    templates: parseCatalogSort(source.templates),
    themes: parseCatalogSort(source.themes),
  }
}

/** Maps a UI sort selection to the Marketplace directory server sort query param. */
export function communitySortFor(sort: CatalogSort): MarketDirectorySort | undefined {
  return sort === 'recent' || sort === 'tips' ? sort : undefined
}

/** Parses an ISO date string or positive epoch milliseconds timestamp, or returns null when absent/invalid. */
export function parseUpdatedTimestamp(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/**
 * Comparator for "Recently updated": timed items descend by latest release timestamp (preserving
 * server/source order on ties), followed by untimed items sorted alphabetically by title.
 */
export function compareByRecent<
  T extends { title: string; updatedAt: number | null; order?: number },
>(a: T, b: T): number {
  const aTimed = a.updatedAt !== null
  const bTimed = b.updatedAt !== null
  if (aTimed && bTimed) {
    const diff = b.updatedAt! - a.updatedAt!
    if (diff !== 0) return diff
    const orderDiff = (a.order ?? 0) - (b.order ?? 0)
    if (orderDiff !== 0) return orderDiff
    return a.title.localeCompare(b.title)
  }
  if (aTimed) return -1
  if (bTimed) return 1
  return a.title.localeCompare(b.title)
}

/**
 * Counts how many leading entries in a `compareByRecent`-sorted list are finalized before more
 * server pages arrive. Entries older than the oldest loaded server timestamp (or untimed local
 * catalog entries) wait until server pagination completes so they never leak onto earlier pages.
 */
export function countRecentReadyEntries(
  entries: readonly { updatedAt: number | null }[],
  oldestServerTimestamp: number | null,
  hasMorePages: boolean,
): number {
  if (!hasMorePages) return entries.length
  if (oldestServerTimestamp === null) return 0
  let count = 0
  for (const entry of entries) {
    if (entry.updatedAt !== null && entry.updatedAt >= oldestServerTimestamp) {
      count += 1
    } else {
      break
    }
  }
  return count
}

/**
 * Counts how many leading entries in a descending metric-sorted list (e.g. Most installed /
 * Most tipped) are finalized before further server pages arrive. Local/catalog entries sit ahead
 * of server entries on ties, so any leading entry with metric >= `lowestServerMetric` cannot be
 * overtaken by subsequent server pages.
 */
export function countRankedReadyEntries(
  entries: readonly { metric: number }[],
  lowestServerMetric: number | null,
  hasMorePages: boolean,
): number {
  if (!hasMorePages) return entries.length
  if (lowestServerMetric === null) return 0
  let count = 0
  for (const entry of entries) {
    if (entry.metric >= lowestServerMetric) {
      count += 1
    } else {
      break
    }
  }
  return count
}

export type McpCategory =
  'development' | 'cloud' | 'data' | 'search' | 'productivity' | 'design' | 'bots'

export const MCP_CATEGORY_ORDER: readonly McpCategory[] = [
  'development',
  'cloud',
  'data',
  'search',
  'productivity',
  'design',
  'bots',
]

/** What a workflow is for. */
export type WorkflowUse = 'build' | 'fix' | 'review' | 'care' | 'plan'

/** Where a plugin shows itself. */
export type PluginUse = 'channels' | 'notices' | 'panels' | 'desktop'

interface ListedWords {
  name: string
  description?: string | null
  category?: string | null
  tags?: readonly string[] | null
}

const named = (input: ListedWords): string =>
  `${input.name} ${(input.tags ?? []).join(' ')}`.toLowerCase()

const WORKFLOW_WORDS: readonly (readonly [WorkflowUse, RegExp])[] = [
  ['fix', /\b(bugs?|fix(es)?|hotfix|incidents?|debug|regression)\b/],
  ['review', /\b(reviews?|audits?|verify)\b/],
  ['care', /\b(refactor\w*|migrat\w*|upgrades?|cleanup|performance|coverage|debt|dependency)\b/],
  ['build', /\b(build|features?|ship|launch|implement\w*|prototype|frontend|backend)\b/],
  ['plan', /\b(research|plan\w*|writ\w*|docs?|documentation|reports?|compare|briefs?|design)\b/],
]

/** Sorts a workflow by what its name and tags say, or its description when they say nothing. */
export function inferWorkflowUse(input: ListedWords): WorkflowUse {
  for (const text of [named(input), (input.description ?? '').toLowerCase()]) {
    for (const [use, words] of WORKFLOW_WORDS) if (words.test(text)) return use
  }
  return 'build'
}

/** Sorts a plugin by where it shows itself, from its name, category and tags. */
export function inferPluginUse(input: ListedWords): PluginUse {
  const text = `${named(input)} ${(input.description ?? '').toLowerCase()}`
  const category = (input.category ?? '').toLowerCase()
  if (
    category === 'bots' ||
    /\b(bot|bots|channel|telegram|discord|slack|feishu|lark|wecom|dingtalk)\b/.test(named(input))
  ) {
    return 'channels'
  }
  if (
    category === 'notifications' ||
    /\b(notif\w*|alerts?|push|webhook|pushover|ntfy)\b/.test(text)
  ) {
    return 'notices'
  }
  if (/\b(menu bar|island|tray|desktop|widget|screen)\b/.test(text)) return 'desktop'
  return 'panels'
}

export type ThemeModeFilter = 'all' | 'both' | 'light' | 'dark'

const CATALOG_PUBLISHERS: Readonly<Record<string, string>> = {
  github: 'GitHub',
  getsentry: 'Sentry',
  sentry: 'Sentry',
  microsoft: 'Microsoft',
  chromedevtools: 'Google',
  google: 'Google',
  upstash: 'Upstash',
  notion: 'Notion',
  'notion.so': 'Notion',
  'notion.com': 'Notion',
  linear: 'Linear',
  'linear.app': 'Linear',
  stripe: 'Stripe',
  'stripe.com': 'Stripe',
  supabase: 'Supabase',
  'supabase.com': 'Supabase',
  cloudflare: 'Cloudflare',
  'cloudflare.com': 'Cloudflare',
  atlassian: 'Atlassian',
  'atlassian.com': 'Atlassian',
  figma: 'Figma',
  'figma.com': 'Figma',
  vercel: 'Vercel',
  'vercel.com': 'Vercel',
  gitlab: 'GitLab',
  'gitlab.com': 'GitLab',
  timescale: 'Timescale',
  neon: 'Neon',
  'neon.tech': 'Neon',
  prisma: 'Prisma',
  'prisma.io': 'Prisma',
  clickhouse: 'ClickHouse',
  posthog: 'PostHog',
  airtable: 'Airtable',
  'airtable.com': 'Airtable',
  zapier: 'Zapier',
  'zapier.com': 'Zapier',
  todoist: 'Todoist',
  'todoist.net': 'Todoist',
  canva: 'Canva',
  'canva.com': 'Canva',
  miroapp: 'Miro',
  miro: 'Miro',
  webflow: 'Webflow',
  'webflow.com': 'Webflow',
  'klingai-dev': 'Kling AI',
  'kling.ai': 'Kling AI',
  'klingai.com': 'Kling AI',
  anthropic: 'Anthropic',
  anthropics: 'Anthropic',
  openai: 'OpenAI',
  expo: 'Expo',
  sveltejs: 'Svelte',
  microsoftdocs: 'Microsoft',
  postmanlabs: 'Postman',
  'circleci.com': 'CircleCI',
  buildkite: 'Buildkite',
  sonarsource: 'SonarSource',
  snyk: 'Snyk',
  'huggingface.co': 'Hugging Face',
  'clerk.com': 'Clerk',
  resend: 'Resend',
  'paypal.com': 'PayPal',
  hashicorp: 'HashiCorp',
  grafana: 'Grafana Labs',
  tencentcloudbase: 'Tencent CloudBase',
  'mongodb-js': 'MongoDB',
  'planetscale.com': 'PlanetScale',
  motherduckdb: 'MotherDuck',
  'amplitude.com': 'Amplitude',
  firebase: 'Firebase',
  'exa-labs': 'Exa',
  firecrawl: 'Firecrawl',
  apify: 'Apify',
  brave: 'Brave',
  'tavily-ai': 'Tavily',
  'perplexity.ai': 'Perplexity',
  mondaycom: 'monday.com',
  yuque: 'Yuque',
  'sanity-io': 'Sanity',
  wix: 'Wix',
  mapbox: 'Mapbox',
  'kettu-labs': 'Kettu',
  kettu: 'Kettu',
}

/**
 * Turns a raw catalog publisher token or domain (such as `getsentry`, `ChromeDevTools`,
 * `linear.app`) into a clean display name (`Sentry`, `Google`, `Linear`).
 */
export function formatCatalogPublisher(
  publisher: string | null | undefined,
  serverId?: string | null,
): string {
  const raw = (publisher ?? '').trim()
  if (raw) {
    const key = raw.toLowerCase()
    if (Object.hasOwn(CATALOG_PUBLISHERS, key)) return CATALOG_PUBLISHERS[key]!
    const stripped = key.replace(/^www\./, '')
    if (Object.hasOwn(CATALOG_PUBLISHERS, stripped)) return CATALOG_PUBLISHERS[stripped]!
    const parts = stripped.split('.')
    if (parts.length >= 2) {
      const root = parts.slice(-2).join('.')
      if (Object.hasOwn(CATALOG_PUBLISHERS, root)) return CATALOG_PUBLISHERS[root]!
    }
    return raw
  }
  const id = (serverId ?? '').trim().toLowerCase()
  if (id.startsWith('io.github.')) {
    const owner = id.slice('io.github.'.length).split('/')[0] ?? ''
    if (owner && Object.hasOwn(CATALOG_PUBLISHERS, owner)) return CATALOG_PUBLISHERS[owner]!
    return owner
  }
  return ''
}

/**
 * Classifies an MCP server into one of the kind page's use categories: a listed server by the
 * catalog section it is in, any other by its category, name, description, and optional tags.
 */
export function inferMcpCategory(input: {
  id?: string | null
  title?: string | null
  description?: string | null
  sectionId?: string | null
  category?: string | null
  tags?: readonly string[] | null
}): McpCategory {
  const section = MCP_CATEGORY_ORDER.find((id) => id === input.sectionId)
  if (section) return section
  const cat = (input.category ?? '').toLowerCase()
  const text =
    `${input.id ?? ''} ${input.title ?? ''} ${input.description ?? ''} ${(input.tags ?? []).join(' ')}`.toLowerCase()

  if (
    cat === 'bots' ||
    cat === 'communication' ||
    cat === 'messaging' ||
    cat === 'channels' ||
    cat === 'alerts' ||
    /\b(slack|discord|telegram|feishu|lark|ntfy|pagerduty|bot|alert|webhook|notify|wechat|wecom|dingtalk|whatsapp)\b/.test(
      text,
    )
  ) {
    return 'bots'
  }
  if (cat === 'cloud' || cat === 'monitoring') return 'cloud'
  if (cat === 'search') return 'search'
  if (
    cat === 'design' ||
    cat === 'frontend' ||
    cat === 'ui' ||
    /\b(figma|canva|miro|webflow|framer|sketch|shadcn|storybook|design|kling)\b/.test(text)
  ) {
    return 'design'
  }
  if (
    cat === 'data' ||
    cat === 'documents' ||
    cat === 'docs' ||
    cat === 'database' ||
    /\b(supabase|neon|postgres|postgresql|prisma|clickhouse|posthog|sqlite|mysql|snowflake|bigquery|database|sql|context7|docs|pdf|docx|xlsx|pptx)\b/.test(
      text,
    )
  ) {
    return 'data'
  }
  if (
    cat === 'productivity' ||
    /\b(notion|linear|atlassian|jira|confluence|airtable|todoist|zapier|calendar|mail|notes)\b/.test(
      text,
    )
  ) {
    return 'productivity'
  }
  return 'development'
}

/**
 * Classifies a skill into one of the six Discover scenarios (`docs`, `frontend`, `backend`,
 * `mobile`, `dev`, `security`) using its category, name, description, and optional tags.
 */
export function inferSkillScenario(input: {
  name: string
  description?: string | null
  category?: SkillCategory | string | null
  tags?: readonly string[] | null
}): SkillScenario {
  const cat = (input.category ?? '').toLowerCase()
  const text =
    `${input.name} ${input.description ?? ''} ${(input.tags ?? []).join(' ')}`.toLowerCase()

  if (
    cat === 'security' ||
    /\b(security|audit|vuln|vulnerability|fuzz|sarif|semgrep|codeql|crypto|pentest|supply-chain|threat|owasp|secret-scan)\b/.test(
      text,
    )
  ) {
    return 'security'
  }
  if (
    /\b(mobile|ios|android|swiftui|uikit|xcode|cocoapods|react-native|expo|flutter|kotlin|jetpack-compose|app-store|testflight)\b/.test(
      text,
    )
  ) {
    return 'mobile'
  }
  if (
    cat === 'documents' ||
    /\b(pdf|docx|xlsx|pptx|word|excel|powerpoint|spreadsheet|slides?|deck|document|doc-coauthoring|internal-comms|brand-guidelines|office)\b/.test(
      text,
    )
  ) {
    return 'docs'
  }
  if (
    cat === 'design' ||
    cat === 'frontend' ||
    /\b(frontend|react|nextjs|next\.js|tailwind|css|html|svelte|vue|figma|design|shadcn|ui-ux|typography|animation|motion|canvas-design|algorithmic-art|theme-factory|web-artifacts|slack-gif)\b/.test(
      text,
    )
  ) {
    return 'frontend'
  }
  if (
    cat === 'backend' ||
    cat === 'cloud' ||
    /\b(backend|cloud|cloudflare|workers?|wrangler|r2|d1|kv|durable-objects|vercel|deploy|docker|kubernetes|k8s|aws|gcp|azure|terraform|supabase|prisma|postgres|postgresql|mysql|sqlite|sql|database|schema|migration|graphql|aspnet|asp\.net|api|server|mcp-builder|cf-cli)\b/.test(
      text,
    )
  ) {
    return 'backend'
  }
  return 'dev'
}

export interface SearchScoreCandidate {
  title: string
  slug?: string | null
  publisher?: string | null
  description?: string | null
  tags?: readonly string[] | null
  official: boolean
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasWordMatch(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false
  const re = new RegExp(`(?:^|[\\s/._:@-])${escapeRegExp(needle)}(?:$|[\\s/._:@-])`, 'i')
  return re.test(haystack)
}

/**
 * Scores how closely a Marketplace entry matches a user's search query.
 * Higher is more relevant; exact/prefix/word title matches outrank description-only hits,
 * with an official-publisher boost breaking ties in favor of official/verified items.
 */
export function scoreSearchCandidate(candidate: SearchScoreCandidate, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0

  const title = candidate.title.trim().toLowerCase()
  const slug = (candidate.slug ?? '').trim().toLowerCase()
  const publisher = (candidate.publisher ?? '').trim().toLowerCase()
  const description = (candidate.description ?? '').trim().toLowerCase()
  const tags = (candidate.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)

  let score = 0
  let titleMatched = false

  // Whole-query title scoring
  if (title === q) {
    score += 1000
    titleMatched = true
  } else if (title.startsWith(q)) {
    score += hasWordMatch(title, q) ? 720 : 620
    titleMatched = true
  } else if (hasWordMatch(title, q)) {
    score += 460
    titleMatched = true
  } else if (title.includes(q)) {
    score += 280
    titleMatched = true
  }

  // Slug / id scoring
  if (slug) {
    const tail = slug.split('/').pop() ?? slug
    if (slug === q || tail === q) {
      score += 180
    } else if (tail.startsWith(q) || hasWordMatch(tail, q)) {
      score += 140
    } else if (slug.includes(q)) {
      score += 70
    }
  }

  // Publisher scoring
  if (publisher) {
    const cleanPub = publisher.replace(/^@/, '')
    if (cleanPub === q) {
      score += 200
    } else if (cleanPub.startsWith(q) || hasWordMatch(cleanPub, q)) {
      score += 130
    } else if (cleanPub.includes(q)) {
      score += 60
    }
  }

  // Tag scoring
  if (tags.some((tag) => tag === q)) score += 120
  else if (tags.some((tag) => tag.includes(q))) score += 60

  // Description scoring
  if (description) {
    if (hasWordMatch(description, q)) score += 70
    else if (description.includes(q)) score += 35
  }

  // Multi-token coverage bonus for queries with spaces
  const tokens = q.split(/\s+/).filter(Boolean)
  if (tokens.length > 1) {
    let titleHits = 0
    let anyHits = 0
    for (const token of tokens) {
      if (title.includes(token)) {
        titleHits++
        anyHits++
      } else if (
        slug.includes(token) ||
        publisher.includes(token) ||
        description.includes(token) ||
        tags.some((tag) => tag.includes(token))
      ) {
        anyHits++
      }
    }
    if (titleHits === tokens.length) score += 300
    else score += titleHits * 75
    if (anyHits === tokens.length) score += 100
  }

  // Official/verified boost prefers official title matches over unreviewed same-name forks,
  // while keeping description-only official matches below exact community title matches.
  if (score > 0 && candidate.official) {
    score += titleMatched ? 360 : 140
  }

  return score
}

const TRAILING_ELLIPSIS_RE = /(?:\.{2,}|…+)\s*$/
const COMPLETE_SENTENCE_END_RE = /(?:[.!?](?=\s|$)|[。！？])/g
const DANGLING_TAIL_PUNCT_RE = /[\s,;:\-–—/|([{（【「『“"‘'、，；：]+$/
const DANGLING_EN_CONNECTOR_RE =
  /(?:^|\s)(?:and|or|but|nor|yet|so|with|without|for|to|of|in|on|at|by|from|as|plus|the|a|an|that|which)$/i
const DANGLING_ZH_CONNECTOR_RE = /(?:和|与|或|及|以及|并|并且|但|但是|的)$/

/**
 * Removes upstream trailing ellipses (`...` / `…`): when a complete sentence precedes the cut,
 * falls back to the end of the last complete sentence; otherwise strips the ellipsis plus any
 * dangling trailing punctuation or connector words.
 */
export function stripTrailingEllipsis(text: string): string {
  if (!TRAILING_ELLIPSIS_RE.test(text)) return text
  const withoutEllipsis = text.replace(TRAILING_ELLIPSIS_RE, '').trimEnd()
  if (!withoutEllipsis) return ''

  let lastSentenceEnd: number | null = null
  for (const match of withoutEllipsis.matchAll(COMPLETE_SENTENCE_END_RE)) {
    lastSentenceEnd = (match.index ?? 0) + match[0].length
  }
  if (lastSentenceEnd !== null) {
    const complete = withoutEllipsis.slice(0, lastSentenceEnd).trim()
    if (complete.length > 0) return complete
  }

  let trimmed = withoutEllipsis
  for (let i = 0; i < 8; i++) {
    const next = trimmed
      .replace(DANGLING_TAIL_PUNCT_RE, '')
      .replace(DANGLING_EN_CONNECTOR_RE, '')
      .replace(DANGLING_ZH_CONNECTOR_RE, '')
      .replace(DANGLING_TAIL_PUNCT_RE, '')
      .trimEnd()
    if (next === trimmed || !next) break
    trimmed = next
  }
  return trimmed || withoutEllipsis
}

/**
 * Keeps Discover row/card descriptions crisp without cutting mid-sentence or showing ellipses:
 * strips upstream trailing ellipses first, keeps short descriptions verbatim, and condenses
 * multi-paragraph agent trigger prompts (such as SKILL.md frontmatter) to their opening sentence
 * (full text stays on the item's detail page).
 */
export function summarizeListDescription(text: string | null | undefined): string | null {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  const cleaned = stripTrailingEllipsis(normalized)
  if (!cleaned) return null
  if (cleaned.length <= 160) return cleaned

  // Find a complete sentence terminator (. ! ? 。！？) followed by whitespace or end-of-string.
  // Skip dot-separated product names like "ASP.NET" or ".pdf" by requiring whitespace after ASCII punctuation.
  let best: number | null = null
  for (const match of cleaned.matchAll(COMPLETE_SENTENCE_END_RE)) {
    const end = (match.index ?? 0) + match[0].length
    if (end >= 32 && end <= 260) {
      best = end
      break
    }
  }
  if (best !== null) {
    return cleaned.slice(0, best).trim()
  }
  return cleaned
}

export interface HighlightSegment {
  text: string
  match: boolean
}

/**
 * Splits `text` into plain and highlighted segments matching `query` (case-insensitive).
 * Safe against regex metacharacters and always returns non-empty segments that join back to `text`.
 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const q = query.trim()
  if (!text || !q) return text ? [{ text, match: false }] : []

  const rawTokens = q.split(/\s+/).filter(Boolean)
  const tokens = rawTokens.length > 1 ? rawTokens.filter((t) => t.length >= 2) : rawTokens
  const candidates = [q, ...tokens]
    .filter(
      (t, i, arr) =>
        t.length > 0 && arr.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i,
    )
    .sort((a, b) => b.length - a.length)

  if (candidates.length === 0) return [{ text, match: false }]

  const pattern = new RegExp(`(${candidates.map(escapeRegExp).join('|')})`, 'gi')
  const segments: HighlightSegment[] = []
  let lastIndex = 0
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0
    const value = match[0]
    if (!value) continue
    if (start > lastIndex) {
      segments.push({ text: text.slice(lastIndex, start), match: false })
    }
    const prev = segments[segments.length - 1]
    if (prev && prev.match) prev.text += value
    else segments.push({ text: value, match: true })
    lastIndex = start + value.length
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), match: false })
  }
  return segments.length > 0 ? segments : [{ text, match: false }]
}

export interface CommunityPagesLike {
  items: readonly unknown[]
  yours?: readonly unknown[]
  next: string | null
  total?: number | null
  loading: boolean
  moreError: string | null
  at?: number
  /** True when auto-buffering hit the page safety cap or a stalled cursor so pagination settles cleanly. */
  capped?: boolean
}

export interface CommunityPaginationMeta {
  count: number
  isOpen: boolean
  loaded: number
  hasMorePages: boolean
  nextCursor: string | null
  loadingMore: boolean
  moreError: string | null
}

/** Extracts pagination status (loaded count, next-page cursor, loading and error) from a community page buffer. */
export function communityPaginationMeta(
  pages: CommunityPagesLike | undefined,
): CommunityPaginationMeta {
  if (!pages) {
    return {
      count: 0,
      isOpen: false,
      loaded: 0,
      hasMorePages: false,
      nextCursor: null,
      loadingMore: false,
      moreError: null,
    }
  }
  const loaded = pages.items.length
  const hasMorePages = pages.next !== null && !pages.capped
  const reported =
    typeof pages.total === 'number' && Number.isInteger(pages.total) && pages.total >= 0
      ? pages.total
      : null
  const hadFirstPage = loaded > 0 || (pages.yours?.length ?? 0) > 0 || (pages.at ?? 0) > 0
  return {
    count: reported !== null ? Math.max(loaded, reported) : loaded,
    isOpen: reported === null && hasMorePages,
    loaded,
    hasMorePages,
    nextCursor: hasMorePages ? pages.next : null,
    loadingMore: pages.loading && hadFirstPage,
    moreError: pages.moreError,
  }
}

export interface MarketInfiniteSliceInput<T> {
  visibleCount: number
  entries: readonly T[]
  totalCount: number
  totalIsOpen: boolean
  hasMorePages: boolean
  needsFullBuffer?: boolean
  /**
   * Prefix length of `entries` whose relative order is finalized before further server pages load
   * (used when merging local catalog entries with cursor-paginated server items).
   */
  readyCount?: number
  loadingMore: boolean
  moreError: string | null
  batchSize: number
  localCount: number
  loadedCommunityCount: number
}

export interface MarketInfiniteSliceResult<T> {
  shown: readonly T[]
  totalCount: number
  hasMoreLocal: boolean
  hasMore: boolean
  needsMoreServer: boolean
  neededCommunity: number
  loadingNext: boolean
  skeletonCount: number
  isComplete: boolean
}

/** Pure progressive slice and cursor-buffer target calculation for Marketplace infinite scroll. */
export function computeMarketInfiniteSlice<T>({
  visibleCount,
  entries,
  totalCount,
  hasMorePages,
  needsFullBuffer = false,
  readyCount,
  loadingMore,
  moreError,
  batchSize,
  localCount,
  loadedCommunityCount,
}: MarketInfiniteSliceInput<T>): MarketInfiniteSliceResult<T> {
  const safeBatch = Math.max(1, Math.floor(batchSize))
  const targetCount = Math.max(safeBatch, Math.floor(visibleCount))
  const knownTotal = Math.max(totalCount, entries.length)
  const finalizedCount =
    hasMorePages && readyCount !== undefined
      ? Math.min(entries.length, Math.max(0, readyCount))
      : entries.length
  const drainingFull = Boolean(needsFullBuffer && hasMorePages)
  const needsMoreServer = drainingFull || (finalizedCount < targetCount && hasMorePages)
  const loadingNext = loadingMore || (needsMoreServer && !moreError)

  // While draining all pages for client-filtered or A-Z views, hold partial slices behind skeletons
  // so viewed cards never reshuffle mid-drain (unless an error requires surfacing buffered items + Retry).
  const sliceEnd =
    hasMorePages && !moreError && readyCount !== undefined
      ? Math.min(targetCount, finalizedCount)
      : targetCount
  const shown = drainingFull && !moreError ? [] : entries.slice(0, sliceEnd)

  const neededCommunity = needsFullBuffer
    ? Number.POSITIVE_INFINITY
    : readyCount !== undefined
      ? Math.max(
          loadedCommunityCount + 1,
          loadedCommunityCount + Math.max(0, targetCount - finalizedCount),
        )
      : Math.max(loadedCommunityCount + 1, targetCount - localCount)

  const hasMoreLocal = entries.length > shown.length
  const hasMore = hasMorePages || hasMoreLocal
  const isComplete = !hasMorePages && !hasMoreLocal
  const skeletonCount = loadingNext ? (shown.length === 0 ? Math.min(12, safeBatch) : 3) : 0

  return {
    shown,
    totalCount: knownTotal,
    hasMoreLocal,
    hasMore,
    needsMoreServer,
    neededCommunity,
    loadingNext,
    skeletonCount,
    isComplete,
  }
}

/** Maps a Marketplace navigation tab to its default search scope (`'all'` for Discover/Installed/Published). */
export function tabToSearchKind(tab: string): DiscoverSearchKind {
  if (tab === 'cards') return 'themes'
  return (DISCOVER_SEARCH_KINDS as readonly string[]).includes(tab)
    ? (tab as DiscoverSearchKind)
    : 'all'
}

/** Computes the next category search scope when the search input text changes. */
export function nextSearchKindOnQueryChange(
  prevQuery: string,
  nextQuery: string,
  currentSearchKind: DiscoverSearchKind | null,
  currentTab: string,
): DiscoverSearchKind | null {
  if (nextQuery.trim() === '') return null
  if (prevQuery.trim() === '' || currentSearchKind === null) {
    return tabToSearchKind(currentTab)
  }
  return currentSearchKind
}

/**
 * True when a category-scoped search found nothing in the active category after finishing,
 * while at least one other category (catalog or installed) has matches to surface directly.
 */
export function shouldShowOtherCategoryFallback(opts: {
  effectiveKind: DiscoverSearchKind
  pending: boolean
  scopedCount: number
  scopedInstalledCount: number
  allCount: number
  allInstalledCount: number
  scopedHasMorePages: boolean
}): boolean {
  return (
    opts.effectiveKind !== 'all' &&
    !opts.pending &&
    !opts.scopedHasMorePages &&
    opts.scopedCount === 0 &&
    opts.scopedInstalledCount === 0 &&
    (opts.allCount > 0 || opts.allInstalledCount > 0)
  )
}

export type SmartAddKind =
  | 'auto'
  | 'plugins'
  | 'skills'
  | 'mcp'
  | 'workflow'
  | 'bot-template'
  | 'role'
  | 'cards'
  | 'themes'
  | 'avatars'

export const SMART_ADD_KINDS: readonly SmartAddKind[] = [
  'auto',
  'plugins',
  'skills',
  'mcp',
  'workflow',
  'bot-template',
  'role',
  'cards',
  'themes',
  'avatars',
]

export type SmartAddTab = 'github' | 'local' | 'mcp'

/** Picks the default source tab inside SmartAddDialog for a pre-selected category. */
export function defaultSmartAddTab(kind: SmartAddKind): SmartAddTab {
  if (kind === 'mcp') return 'mcp'
  if (kind === 'themes' || kind === 'avatars' || kind === 'cards') return 'local'
  return 'github'
}

/** Maps an Installed page subtab to the matching SmartAdd pre-selected category. */
export function smartAddKindForInstalledSubtab(subtab: string): SmartAddKind {
  switch (subtab) {
    case 'plugins':
      return 'plugins'
    case 'mcp':
      return 'mcp'
    case 'skills':
      return 'skills'
    case 'workflows':
      return 'workflow'
    case 'cards':
      return 'cards'
    case 'themes':
      return 'themes'
    case 'avatars':
      return 'avatars'
    default:
      return 'auto'
  }
}

export function smartAddKindToPublishableKind(kind: SmartAddKind): PublishableKind | null {
  switch (kind) {
    case 'plugins':
      return 'agent-plugin'
    case 'skills':
      return 'skill'
    case 'mcp':
      return 'mcp-server'
    case 'workflow':
      return 'workflow'
    case 'themes':
      return 'theme'
    case 'avatars':
      return 'avatar-pack'
    case 'cards':
      return 'card'
    case 'bot-template':
      return 'bot-template'
    case 'role':
      return 'role'
    default:
      return null
  }
}

/**
 * Selects default inspected items after a GitHub or local scan: when a target category is
 * pre-selected and matches valid items, pre-select those matching items; otherwise keep the
 * standard default (all valid items for local folders, or first valid item for GitHub repos).
 */
export function preferredInspectKeys(
  items: readonly { key: string; kind: PublishableKind; valid: boolean }[],
  kind: SmartAddKind,
  selectAllByDefault: boolean,
): string[] {
  const valid = items.filter((item) => item.valid)
  if (valid.length === 0) return []
  const target = smartAddKindToPublishableKind(kind)
  if (target) {
    const matching = valid.filter((item) => item.kind === target)
    if (matching.length > 0) return matching.map((item) => item.key)
  }
  return selectAllByDefault ? valid.map((item) => item.key) : [valid[0]!.key]
}

export interface SearchKindChip {
  kind: DiscoverSearchKind
  count: number
  /** True when further community pages exist and this chip's count is a lower bound (`N+`). */
  open: boolean
  selected: boolean
}

/**
 * Builds the Marketplace search category filter chips. While further community search pages exist,
 * every category chip stays visible and clickable even at 0 loaded matches so categories that only
 * appear on later pages remain discoverable, and an empty selected category stays active.
 */
export function buildSearchKindChips(opts: {
  counts: Record<DiscoverSearchKind, number>
  installedCounts: Record<DiscoverSearchKind, number>
  selectedKind: DiscoverSearchKind
  hasMorePages: boolean
}): {
  effectiveKind: DiscoverSearchKind
  chips: SearchKindChip[]
} {
  const countOf = (kind: DiscoverSearchKind): number =>
    opts.counts[kind] > 0 ? opts.counts[kind] : opts.installedCounts[kind]

  const effectiveKind = opts.selectedKind
  const chips: SearchKindChip[] = [
    {
      kind: 'all',
      count: countOf('all'),
      open: opts.hasMorePages,
      selected: effectiveKind === 'all',
    },
  ]
  for (const kind of DISCOVER_SEARCH_KINDS) {
    const count = countOf(kind)
    if (count === 0 && effectiveKind !== kind && !opts.hasMorePages) continue
    chips.push({
      kind,
      count,
      open: opts.hasMorePages && count > 0,
      selected: effectiveKind === kind,
    })
  }
  return { effectiveKind, chips }
}

export const REMEMBERED_CATALOG_SERVERS = 32

/** Records an opened or acted-on MCP server snapshot in a bounded LRU map keyed by server id. */
export function rememberCatalogServer(
  remembered: Readonly<Record<string, CatalogServer>>,
  server: CatalogServer,
  limit = REMEMBERED_CATALOG_SERVERS,
): Record<string, CatalogServer> {
  const keys = Object.keys(remembered)
  if (remembered[server.id] === server && keys[keys.length - 1] === server.id) {
    return remembered as Record<string, CatalogServer>
  }
  const next: Record<string, CatalogServer> = { ...remembered }
  delete next[server.id]
  next[server.id] = server
  const nextKeys = Object.keys(next)
  if (nextKeys.length > limit) {
    for (const stale of nextKeys.slice(0, nextKeys.length - limit)) {
      delete next[stale]
    }
  }
  return next
}

/**
 * Resolves an MCP server's catalog metadata by id from regular catalog sections, current search
 * results, previous search results kept visible during an in-flight/failed search, or a snapshot
 * captured when opening the server's card.
 */
export function resolveCatalogServerEntry(
  state: {
    catalog: MarketCatalog | null
    search: {
      result: MarketSearch | null
      previousResult?: MarketSearch | null
    } | null
    rememberedServers?: Readonly<Record<string, CatalogServer>>
  },
  id: string,
): CatalogServer | null {
  for (const section of state.catalog?.sections ?? []) {
    const found = section.items.find((item) => item.id === id)
    if (found) return found
  }
  return (
    state.search?.result?.items.find((item) => item.id === id) ??
    state.search?.previousResult?.items.find((item) => item.id === id) ??
    state.rememberedServers?.[id] ??
    null
  )
}
