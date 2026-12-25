// What a Marketplace item's tile shows, in order: a Kettu plugin's own icon; a bundled brand mark;
// the icon of the site a remote MCP server connects to; a glyph and color Kettu gives the items it
// knows; a plugin's category glyph on its harness's color; else its kind's glyph and color.

import {
  AiBrain01Icon,
  Analytics01Icon,
  ArrowDataTransferHorizontalIcon,
  Book02Icon,
  BookOpen01Icon,
  BrowserIcon,
  Briefcase01Icon,
  Calculator01Icon,
  ChartColumnIcon,
  CheckListIcon,
  CodeIcon,
  ColorPickerIcon,
  CommandLineIcon,
  Database01Icon,
  Doc01Icon,
  FlashIcon,
  Flowchart01Icon,
  GitPullRequestIcon,
  Image01Icon,
  Location01Icon,
  Mail01Icon,
  Message01Icon,
  Money03Icon,
  Note01Icon,
  PaintBoardIcon,
  PaintBrush01Icon,
  Pdf01Icon,
  PenTool03Icon,
  PlugSocketIcon,
  Ppt01Icon,
  PuzzleIcon,
  Rocket01Icon,
  Shield01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  TestTube01Icon,
  WorkflowSquare03Icon,
  Wrench01Icon,
  Xls01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { McpSpec, PluginHarness } from '@shared/marketplace'
import {
  formatCatalogPublisher,
  inferSkillScenario,
  type SkillScenario,
} from '@shared/marketplace-discover'
import type { WireWorkflowEntry } from '@shared/workflow'
import { kettuId, type CommunityItem } from '@shared/market-community'
import klingUrl from '@lobehub/icons-static-svg/icons/kling-color.svg'
import { organizationAuthor, publisherAuthor, type TileAuthor } from './author-tile-model'
import { brandMark, type Mark } from './brand-marks'
import { pluginName } from './model'

/**
 * What a tile stands for. `name` is a skill's or a server's name as its source gives it. `author`
 * stands in, by its avatar, for a listing that has no icon of its own.
 */
export type TileSubject = TileSubjectOf & { author?: TileAuthor | null }

type TileSubjectOf =
  | {
      kind: 'mcp'
      id: string
      /** Optional local server name, used to infer bundled brand marks when `brand` is absent. */
      name?: string | null
      brand: string | null
      /** The address a remote server connects to, whose site's icon stands for it. */
      site?: string | null
      /** False for unreviewed Registry servers, which get a neutral tile and no borrowed brand mark. */
      official?: boolean
    }
  | {
      kind: 'plugin'
      harness: PluginHarness
      id: string
      category: string | null
      /** False for a plugin anyone may publish, whose name earns it no maker's mark. */
      marks?: boolean
    }
  | { kind: 'skill'; name: string; scenario?: SkillScenario }
  | { kind: 'workflow'; id: string; source: WireWorkflowEntry['source'] }
  | { kind: 'theme'; name: string }
  | { kind: 'card'; name: string }
  | {
      // A Kettu plugin: the icon its package carries, else a glyph on a color its name picks.
      kind: 'kettu-plugin'
      name: string
      /** False for a plugin anyone may publish, whose name earns it no maker's mark. */
      marks: boolean
      /** The package's own icon, as a data URL. */
      icon: string | null
    }

export type TileSize = 'small' | 'compact' | 'row' | 'big'

export const serverSubject = (server: {
  id: string
  name?: string | null
  brand: string | null
  spec?: McpSpec
  official?: boolean
  publisher?: string | null
}): TileSubject => ({
  kind: 'mcp',
  id: server.id,
  name: server.name ?? null,
  brand: server.brand,
  site: server.spec?.type === 'http' ? server.spec.url : null,
  ...(server.official !== undefined ? { official: server.official } : {}),
  ...(server.official !== false && server.publisher
    ? { author: organizationAuthor(formatCatalogPublisher(server.publisher)) }
    : {}),
})

export const pluginSubject = (plugin: {
  harness: PluginHarness
  id: string
  category?: string | null
  marks?: boolean
}): TileSubject => ({
  kind: 'plugin',
  harness: plugin.harness,
  id: plugin.id,
  category: plugin.category ?? null,
  ...(plugin.marks === false ? { marks: false } : {}),
})

export const skillSubject = (name: string, scenario?: SkillScenario): TileSubject => ({
  kind: 'skill',
  name,
  ...(scenario ? { scenario } : {}),
})

export const kettuPluginSubject = (plugin: {
  name: string
  official?: boolean
  icon?: string | null
}): TileSubject => ({
  kind: 'kettu-plugin',
  name: plugin.name,
  marks: plugin.official === true,
  icon: plugin.icon ?? null,
})

export const workflowSubject = (workflow: {
  id: string
  source: WireWorkflowEntry['source']
}): TileSubject => ({
  kind: 'workflow',
  id: workflow.id,
  source: workflow.source,
})

export const themeSubject = (name: string): TileSubject => ({ kind: 'theme', name })

/** `name` is the card's id, by which it gets its glyph and color. */
export const cardSubject = (name: string): TileSubject => ({ kind: 'card', name })

/**
 * A listing's tile: a plugin's own icon, else its kind's glyph, and a maker's mark only for Kettu's
 * own publisher, since anyone else may take a name.
 */
export function communitySubject(
  item: Pick<CommunityItem, 'id' | 'kind' | 'harness' | 'slug' | 'icon'> & {
    official?: boolean
    description?: string
    category?: string | null
    tags?: readonly string[]
    handle?: string
  },
): TileSubject {
  // A card has a picture of what it draws, not of who made it.
  if (item.kind === 'card') return cardSubject(item.slug)
  const official = item.official === true
  return {
    ...communitySubjectOf(item, official),
    author: publisherAuthor(item.handle, { official }),
  }
}

function communitySubjectOf(
  item: Parameters<typeof communitySubject>[0],
  official: boolean,
): TileSubject {
  if (item.kind === 'skill') {
    return skillSubject(
      item.slug,
      inferSkillScenario({
        name: item.slug,
        description: item.description,
        category: item.category,
        tags: item.tags,
      }),
    )
  }
  if (item.kind === 'workflow') return workflowSubject({ id: item.slug, source: 'community' })
  if (item.kind === 'theme' || item.kind === 'avatar-pack') return themeSubject(item.slug)
  if (item.kind === 'agent-plugin') {
    return kettuPluginSubject({ name: item.slug, official, icon: item.icon })
  }
  if (item.kind === 'plugin') {
    return pluginSubject({
      harness: item.harness ?? 'claude-code',
      id: item.slug,
      marks: false,
    })
  }
  return serverSubject({ id: kettuId(item.id), brand: null, official })
}

interface Glyph {
  icon: IconSvgElement
  /** The tile's color; the harness's for a plugin when absent. */
  color?: string
}

// The skills of anthropics/skills, which the catalog lists first.
const SKILLS: Record<string, Glyph> = {
  pdf: { icon: Pdf01Icon, color: 'var(--tile-pdf)' },
  docx: { icon: Doc01Icon, color: 'var(--tile-word)' },
  xlsx: { icon: Xls01Icon, color: 'var(--tile-excel)' },
  pptx: { icon: Ppt01Icon, color: 'var(--tile-powerpoint)' },
  'webapp-testing': { icon: TestTube01Icon, color: 'var(--tile-teal)' },
  'mcp-builder': { icon: PlugSocketIcon, color: 'var(--tile-violet)' },
  'skill-creator': { icon: SparklesIcon, color: 'var(--tile-violet)' },
  'frontend-design': { icon: PaintBrush01Icon, color: 'var(--tile-cyan)' },
  'canvas-design': { icon: ColorPickerIcon, color: 'var(--tile-pink)' },
  'algorithmic-art': { icon: PenTool03Icon, color: 'var(--tile-pink)' },
  'theme-factory': { icon: PaintBrush01Icon, color: 'var(--tile-pink)' },
  'brand-guidelines': { icon: Book02Icon, color: 'var(--tile-amber)' },
  'slack-gif-creator': { icon: Image01Icon, color: 'var(--tile-amber)' },
  'internal-comms': { icon: Mail01Icon, color: 'var(--tile-sky)' },
  'web-artifacts-builder': { icon: BrowserIcon, color: 'var(--tile-sky)' },
  'doc-coauthoring': { icon: Note01Icon, color: 'var(--tile-slate)' },
}

// The best-known plugins without a brand, on their harness's color.
const PLUGINS: Record<string, Glyph> = {
  'code-review': { icon: GitPullRequestIcon },
  'pr-review-toolkit': { icon: GitPullRequestIcon },
  'frontend-design': { icon: PaintBrush01Icon },
  'commit-commands': { icon: CommandLineIcon },
  'security-guidance': { icon: Shield01Icon },
  'feature-dev': { icon: CodeIcon },
  'code-simplifier': { icon: Wrench01Icon },
  'agent-sdk-dev': { icon: AiBrain01Icon },
  'plugin-dev': { icon: PuzzleIcon },
  'skill-creator': { icon: SparklesIcon },
  superpowers: { icon: FlashIcon },
  context7: { icon: BookOpen01Icon },
}

const SERVERS: Record<string, Glyph> = {
  'io.github.upstash/context7': { icon: BookOpen01Icon, color: 'var(--tile-emerald)' },
  'com.neon/mcp': { icon: Database01Icon, color: 'var(--tile-emerald)' },
  'com.zapier/mcp': { icon: FlashIcon, color: 'var(--brand-zapier)' },
  'com.canva.mcp/mcp': { icon: PaintBrush01Icon, color: 'var(--brand-canva)' },
}

// Plugin categories as Claude Code's and Codex's marketplaces word them, by a word in them.
const CATEGORIES: [RegExp, IconSvgElement][] = [
  [/secur/, Shield01Icon],
  [/test/, TestTube01Icon],
  [/data|database/, Database01Icon],
  [/monitor|analytic|observ/, Analytics01Icon],
  [/deploy|infra/, Rocket01Icon],
  [/design|creativ/, PaintBrush01Icon],
  [/automat|workflow/, FlashIcon],
  [/learn|educat|research/, BookOpen01Icon],
  [/location|travel|map/, Location01Icon],
  [/math|financ/, Calculator01Icon],
  [/money|payment|commerce/, Money03Icon],
  [/migrat/, ArrowDataTransferHorizontalIcon],
  [/communicat|chat|messag/, Message01Icon],
  [/business|operation/, Briefcase01Icon],
  [/productiv/, CheckListIcon],
  [/develop|engineer|code/, CodeIcon],
]

// Cards for replies, by a word in their id.
const CARD_GLYPHS: [RegExp, IconSvgElement][] = [
  [/schema|database|table/, Database01Icon],
  [/gantt|plan|task|board/, CheckListIcon],
  [/api|code|diff|key/, CodeIcon],
  [/color|palette|design/, ColorPickerIcon],
  [/path|flow|tree|graph/, Flowchart01Icon],
]

// The user's workflows, colored by how they came; an older host's own as the community's.
const WORKFLOW_COLOR: Record<WireWorkflowEntry['source'], string> = {
  official: 'var(--tile-teal)',
  github: 'var(--tile-sky)',
  file: 'var(--tile-slate)',
  agent: 'var(--tile-cyan)',
  user: 'var(--tile-violet)',
  community: 'var(--tile-teal)',
  plugin: 'var(--tile-teal)',
}

const HARNESS_COLOR: Record<PluginHarness, string> = {
  'claude-code': 'var(--brand-claude)',
  codex: 'var(--brand-codex-3)',
}

type Art =
  | { type: 'image'; src: string; inset?: boolean }
  | { type: 'mark'; mark: Mark }
  | {
      type: 'glyph'
      icon: IconSvgElement
      color: string
      neutral?: boolean
      /** The kind's default glyph, drawn only when the item has no icon of its own. */
      fallback?: boolean
    }

const SKILL_SCENARIO_GLYPHS: Record<SkillScenario, { icon: IconSvgElement; color: string }> = {
  docs: { icon: Doc01Icon, color: 'var(--tile-sky)' },
  frontend: { icon: PaintBrush01Icon, color: 'var(--tile-pink)' },
  backend: { icon: Database01Icon, color: 'var(--tile-teal)' },
  mobile: { icon: SmartPhone01Icon, color: 'var(--tile-cyan)' },
  dev: { icon: CommandLineIcon, color: 'var(--tile-violet)' },
  security: { icon: Shield01Icon, color: 'var(--tile-amber)' },
}

function categoryGlyph(category: string | null): IconSvgElement {
  const words = category?.toLowerCase() ?? ''
  return CATEGORIES.find(([pattern]) => pattern.test(words))?.[1] ?? PuzzleIcon
}

// The colors a Kettu plugin's tile picks from by its name, the draft's mix of warm and cool.
const KETTU_PLUGIN_COLORS = [
  'var(--tile-violet)',
  'var(--tile-sky)',
  'var(--tile-teal)',
  'var(--tile-emerald)',
  'var(--tile-pink)',
  'var(--tile-cyan)',
  'var(--tile-amber)',
  'var(--tile-slate)',
]

function nameColor(name: string): string {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return KETTU_PLUGIN_COLORS[hash % KETTU_PLUGIN_COLORS.length]!
}

/** The tile color a name or account always gets. */
export function tileColorFor(key: string): string {
  return nameColor(key)
}

// Known aliases and hostnames that map imported or local MCP servers to a bundled brand mark.
const BRAND_ALIASES: Record<string, string> = {
  'chrome-devtools': 'chrome',
  'chrome-devtools-mcp': 'chrome',
  githubcopilot: 'github',
  klingai: 'kling',
  postgres: 'postgresql',
  mongo: 'mongodb',
}

// Bundled raster/color SVG brand icons for curated services that do not use monochrome Simple Icons.
const BRAND_IMAGES: Readonly<Record<string, string>> = {
  kling: klingUrl,
}

function brandImage(brand: string | null | undefined): string | null {
  if (!brand) return null
  const normalized = brand.trim().toLowerCase()
  if (!normalized) return null
  const resolved = BRAND_ALIASES[normalized] ?? normalized
  return Object.hasOwn(BRAND_IMAGES, resolved) ? BRAND_IMAGES[resolved]! : null
}

function inferBrandImage(text: string | null | undefined): string | null {
  if (!text) return null
  const normalized = text.trim().toLowerCase()
  if (!normalized) return null
  const direct = brandImage(normalized)
  if (direct) return direct
  for (const segment of normalized.split(/[/:._-]+/).filter(Boolean)) {
    const found = brandImage(segment)
    if (found) return found
  }
  return null
}

function inferBrandImageFromSite(site: string | null | undefined): string | null {
  if (!site) return null
  const host = URL.parse(site)?.hostname.toLowerCase()
  if (!host) return null
  for (const label of host.split('.')) {
    const found = brandImage(label)
    if (found) return found
  }
  return null
}

function inferBrandToken(text: string | null | undefined): Mark | null {
  if (!text) return null
  const normalized = text.trim().toLowerCase()
  if (!normalized) return null
  const direct = brandMark(normalized) ?? brandMark(BRAND_ALIASES[normalized] ?? null)
  if (direct) return direct
  const segments = normalized.split(/[/:._-]+/).filter(Boolean)
  for (const segment of segments) {
    // Avoid mistaking `io.github.<owner>/...` registry prefixes for GitHub itself.
    if (
      segment === 'github' &&
      normalized.startsWith('io.github.') &&
      !normalized.startsWith('io.github.github/')
    ) {
      continue
    }
    const found = brandMark(segment) ?? brandMark(BRAND_ALIASES[segment] ?? null)
    if (found) return found
  }
  return null
}

function inferBrandFromSite(site: string | null | undefined): Mark | null {
  if (!site) return null
  const host = URL.parse(site)?.hostname.toLowerCase()
  if (!host) return null
  const labels = host.split('.')
  for (const label of labels) {
    const found = brandMark(label) ?? brandMark(BRAND_ALIASES[label] ?? null)
    if (found) return found
  }
  return null
}

export type FeaturedCoverArt =
  | { color: string; type: 'mark'; mark: Mark }
  | { color: string; type: 'glyph'; icon: IconSvgElement }

const DARK_MONOCHROME_TILES = new Set([
  'var(--brand-github)',
  'var(--brand-vercel)',
  'var(--brand-supabase-tile)',
  'var(--brand-clickhouse-tile)',
])

function markCoverColor(mark: Mark): string {
  if (mark.tile && !DARK_MONOCHROME_TILES.has(mark.tile)) return mark.tile
  if (mark.ink && mark.ink !== 'currentColor' && mark.ink !== 'var(--brand-tile-ink)') {
    return mark.ink
  }
  const pathFill = mark.paths.find((p) => p.fill && p.fill !== 'var(--brand-chrome-ring)')?.fill
  if (pathFill) return pathFill
  return 'var(--fill-ink)'
}

/** Accent color and faint background watermark glyph for a Discover Featured card cover. */
export function featuredCoverArt(subject: TileSubject): FeaturedCoverArt {
  const art = tileArt(subject)
  if (art.type === 'mark') {
    return { color: markCoverColor(art.mark), type: 'mark', mark: art.mark }
  }
  if (art.type === 'glyph') {
    const icon = subject.kind === 'workflow' ? WorkflowSquare03Icon : art.icon
    const color = art.neutral ? 'var(--tile-slate)' : art.color
    return { color, type: 'glyph', icon }
  }
  if (subject.kind === 'kettu-plugin') {
    if (subject.marks) {
      const mark = brandMark(subject.name) ?? inferBrandToken(subject.name)
      if (mark) return { color: markCoverColor(mark), type: 'mark', mark }
    }
    const lower = subject.name.toLowerCase()
    if (/telegram|feishu|lark|discord|slack|wechat|wecom|qq|channel|bot/.test(lower)) {
      return { color: 'var(--tile-sky)', type: 'glyph', icon: Message01Icon }
    }
    if (/pulse|usage|island|monitor|metric/.test(lower)) {
      return { color: 'var(--tile-cyan)', type: 'glyph', icon: Analytics01Icon }
    }
  }
  const fallbackName =
    subject.kind === 'kettu-plugin'
      ? subject.name
      : subject.kind === 'mcp'
        ? subject.id
        : subject.kind === 'theme' || subject.kind === 'card'
          ? subject.name
          : 'item'
  const fallbackIcon =
    subject.kind === 'kettu-plugin' || subject.kind === 'plugin'
      ? PuzzleIcon
      : subject.kind === 'mcp'
        ? PlugSocketIcon
        : subject.kind === 'workflow'
          ? WorkflowSquare03Icon
          : subject.kind === 'theme'
            ? PaintBoardIcon
            : subject.kind === 'card'
              ? ChartColumnIcon
              : SparklesIcon
  return { color: nameColor(fallbackName), type: 'glyph', icon: fallbackIcon }
}

export function tileArt(subject: TileSubject): Art {
  if (subject.kind === 'kettu-plugin') {
    if (subject.icon) return { type: 'image', src: subject.icon }
    const mark = subject.marks ? brandMark(subject.name) : null
    if (mark) return { type: 'mark', mark }
    return { type: 'glyph', icon: PuzzleIcon, color: nameColor(subject.name), fallback: true }
  }
  if (subject.kind === 'mcp') {
    if (subject.official === false) {
      return {
        type: 'glyph',
        icon: PlugSocketIcon,
        color: 'var(--tile-slate)',
        neutral: true,
        fallback: true,
      }
    }
    const mark =
      brandMark(subject.brand) ??
      inferBrandToken(subject.name) ??
      inferBrandToken(subject.id) ??
      inferBrandFromSite(subject.site)
    if (mark) return { type: 'mark', mark }
    const image =
      brandImage(subject.brand) ??
      inferBrandImage(subject.name) ??
      inferBrandImage(subject.id) ??
      inferBrandImageFromSite(subject.site)
    if (image) return { type: 'image', src: image, inset: true }
    const glyph = SERVERS[subject.id]
    return glyph
      ? { type: 'glyph', icon: glyph.icon, color: glyph.color ?? 'var(--tile-slate)' }
      : { type: 'glyph', icon: PlugSocketIcon, color: 'var(--tile-slate)', fallback: true }
  }
  if (subject.kind === 'workflow') {
    return {
      type: 'glyph',
      icon: Flowchart01Icon,
      color: WORKFLOW_COLOR[subject.source],
      fallback: true,
    }
  }
  if (subject.kind === 'theme') {
    return { type: 'glyph', icon: PaintBoardIcon, color: nameColor(subject.name), fallback: true }
  }
  if (subject.kind === 'card') {
    const icon = CARD_GLYPHS.find(([word]) => word.test(subject.name))?.[1] ?? ChartColumnIcon
    return { type: 'glyph', icon, color: nameColor(subject.name), fallback: true }
  }
  if (subject.kind === 'skill') {
    const glyph = SKILLS[subject.name]
    if (glyph)
      return { type: 'glyph', icon: glyph.icon, color: glyph.color ?? 'var(--tile-violet)' }
    const fallback =
      SKILL_SCENARIO_GLYPHS[subject.scenario ?? inferSkillScenario({ name: subject.name })]
    return { type: 'glyph', icon: fallback.icon, color: fallback.color, fallback: true }
  }
  const name = pluginName(subject.id)
  const marks = subject.marks !== false
  const mark = marks ? brandMark(name) : null
  if (mark) return { type: 'mark', mark }
  const glyph = marks ? PLUGINS[name] : undefined
  return {
    type: 'glyph',
    icon: glyph?.icon ?? categoryGlyph(subject.category),
    color: glyph?.color ?? HARNESS_COLOR[subject.harness],
    fallback: !glyph,
  }
}
