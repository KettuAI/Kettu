import { createMermaidPlugin, type MermaidConfig } from '@streamdown/mermaid'
import {
  GROUP_HUE_ORDER,
  REPLY_BASE_LIGHT,
  REPLY_HUES,
  resolveReplyDiagramTheme,
  type ReplyDiagramTheme,
} from '@shared/diagram/reply-palette'
import { renderReplyMermaid, type TextMeasureFn } from '@shared/diagram/reply-mermaid'
import { isMermaidSyntaxError, renderWithMermaidFallback } from '@shared/mermaid-fallback'
import {
  DEFAULT_STANDALONE_MERMAID_FONT_FAMILY,
  resolveStandaloneMermaidFontFamily,
} from '@shared/mermaid-font'
import type { SettingsFile } from '@shared/settings'
import type { Theme } from '@shared/themes'
import { createCssColorResolver, normalizeCssColor } from '@renderer/lib/css-color'
import { isDarkColorValue, isDocumentDarkMode, readReplyDiagramTheme } from './reply-diagram-theme'

export { isDocumentDarkMode, readReplyDiagramTheme }

export interface MermaidPicture {
  url: string
  width: number
  /** Standalone SVG with solid theme background for downloaded files. */
  xml: string
  /** Transparent SVG without a baked background rect for the frameless canvas viewer. */
  viewXml?: string
}

export type MermaidRenderResult = MermaidPicture | { error: string }

/** Prefix for Mermaid render IDs so globals.css isolates their temporary `d${id}` host div. */
export const MERMAID_RENDER_ID_PREFIX = 'kettu-mermaid-'

const SVG_NS = 'http://www.w3.org/2000/svg'
const RENDER_CONFIG_VERSION =
  'v6|kettu-diagram|strict|base|htmlLabels:false|padding:14|rx10|standalone-font|dark'
const IDLE_TIMEOUT_MS = 120

export type MermaidThemeVariableValue = string | boolean
export type MermaidThemeVariables = Record<string, MermaidThemeVariableValue>

const DESKTOP_CACHE_LIMITS = {
  maxEntries: 96,
  maxBytes: 16 * 1024 * 1024,
} as const

const WEB_CACHE_LIMITS = {
  maxEntries: 64,
  maxBytes: 8 * 1024 * 1024,
} as const

const isWebClient = (): boolean =>
  typeof window !== 'undefined' &&
  (window as { kettu?: { client?: string } }).kettu?.client === 'web'

function defaultCacheLimits(): MermaidCacheLimits {
  return isWebClient() ? WEB_CACHE_LIMITS : DESKTOP_CACHE_LIMITS
}

export interface MermaidCacheLimits {
  maxEntries: number
  maxBytes: number
}

/** Rough UTF-16 byte footprint of a cached Mermaid picture entry. */
export function estimatePictureBytes(picture: MermaidPicture): number {
  return (picture.url.length + picture.xml.length + (picture.viewXml?.length ?? 0)) * 2
}

/**
 * Stable signature covering the fixed Mermaid render config and resolved theme tokens.
 * Any change in light/dark mode, custom theme palette, or user font yields a distinct key.
 */
export function mermaidThemeKey(variables: MermaidThemeVariables): string {
  const tokens = Object.keys(variables)
    .sort()
    .map((key) => `${key}=${String(variables[key] ?? '')}`)
  return `${RENDER_CONFIG_VERSION}|${tokens.join('|')}`
}

/** Where a diagram is drawn: the width it has to fit, and the language its dates are written in. */
export interface MermaidPlace {
  /** The width of the text it stands in, in CSS pixels (bucketed). */
  room?: number
  locale?: string
}

/** Cache key pairing a diagram's source with its resolved theme/config signature and its place. */
export function mermaidCacheKey(code: string, themeKey: string, place?: MermaidPlace): string {
  const { room, locale } = place ?? {}
  const scope = `${themeKey}${room ? `|r=${room}` : ''}${locale ? `|l=${locale}` : ''}`
  return `${scope}\0${code}`
}

const NON_COLOR_THEME_VARS = new Set(['fontFamily', 'fontSize', 'pieOpacity'])

function parseBooleanThemeVar(value: MermaidThemeVariableValue): boolean | null {
  if (typeof value === 'boolean') return value
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  return null
}

/**
 * Normalizes every color entry in Mermaid's `themeVariables` to `#rrggbb` or comma-separated
 * `rgba(r, g, b, a)`, preserves boolean `darkMode`, and omits empty or unparseable color values
 * so Mermaid's internal `khroma` color library never throws `Unsupported color format`.
 */
export function sanitizeMermaidThemeVariables(
  variables: MermaidThemeVariables,
): MermaidThemeVariables {
  const resolver = createCssColorResolver()
  try {
    const out: MermaidThemeVariables = {}
    for (const [key, value] of Object.entries(variables)) {
      if (key === 'darkMode') {
        const flag = parseBooleanThemeVar(value)
        if (flag !== null) out.darkMode = flag
        continue
      }
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (!trimmed) continue
      if (NON_COLOR_THEME_VARS.has(key)) {
        out[key] = trimmed
        continue
      }
      const normalized = resolver.resolve(trimmed)
      if (normalized) {
        out[key] = normalized
      }
    }
    return out
  } finally {
    resolver.dispose()
  }
}

function readPageFontFamilies(): string[] {
  if (typeof document === 'undefined' || !document.fonts) return []
  const families: string[] = []
  document.fonts.forEach((face) => {
    if (face.family) families.push(face.family)
  })
  return families
}

/**
 * Builds Mermaid theme variables for the diagrams it draws itself, such as timeline, journey and
 * gitGraph, from the shared 8-hue reply palette so they match custom-drawn ones.
 */
function fallbackPaletteVars(replyTheme: ReplyDiagramTheme): MermaidThemeVariables {
  const { hues, base } = replyTheme
  const vars: MermaidThemeVariables = {
    pieTitleTextColor: base.text,
    pieSectionTextColor: REPLY_BASE_LIGHT.bg,
    pieLegendTextColor: base.text,
    pieOpacity: '0.92',
    taskBkgColor: hues.blue.fill,
    taskBorderColor: hues.blue.line,
    taskTextColor: hues.blue.ink,
    taskTextDarkColor: hues.blue.ink,
    taskTextOutsideColor: base.text,
    activeTaskBkgColor: hues.violet.fill,
    activeTaskBorderColor: hues.violet.line,
    critBkgColor: hues.red.fill,
    critBorderColor: hues.red.line,
    todayLineColor: hues.coral.line,
    sectionBkgColor: base.bg,
    sectionBkgColor2: hues.gray.wash,
    commitLabelColor: base.text,
    commitLabelBackground: base.bg,
    tagLabelColor: hues.amber.ink,
    tagLabelBackground: hues.amber.fill,
    tagLabelBorder: hues.amber.line,
  }
  const pieOrder = [...GROUP_HUE_ORDER, 'red', 'gray'] as const
  pieOrder.forEach((hue, i) => {
    const swatch = hues[hue]
    vars[`pie${i + 1}`] = swatch.line
    vars[`cScale${i}`] = swatch.fill
    vars[`cScalePeer${i}`] = swatch.line
    vars[`cScaleLabel${i}`] = swatch.ink
    vars[`git${i}`] = swatch.line
    vars[`gitBranchLabel${i}`] = swatch.ink
  })
  REPLY_HUES.slice(0, 4).forEach((hue, i) => {
    vars[`pie${i + 9}`] = hues[hue].fill
  })
  return vars
}

/**
 * Derives a `ReplyDiagramTheme` directly from resolved `MermaidThemeVariables` so custom draws
 * stay synchronized with theme snapshots and unit-test overrides.
 */
export function replyThemeFromVariables(variables: MermaidThemeVariables): ReplyDiagramTheme {
  const bg = typeof variables.background === 'string' ? variables.background : ''
  const darkFlag = parseBooleanThemeVar(variables.darkMode ?? '')
  const dark = darkFlag ?? (bg ? isDarkColorValue(bg) : null) ?? false
  const str = (key: string) => {
    const v = variables[key]
    return typeof v === 'string' && v.trim() ? v.trim() : undefined
  }
  return resolveReplyDiagramTheme(dark, {
    bg: str('background'),
    text: str('textColor'),
    edge: str('lineColor'),
    rule: str('gridColor') ?? str('secondaryBorderColor'),
  })
}

/**
 * The diagram's colors from the theme's tokens, read as normalized sRGB values: Mermaid derives
 * shades via `khroma`, which rejects `var()` and modern CSS color functions such as `color-mix()`
 * or `oklch()`. Uses the 8-hue semantic palette for the diagrams Mermaid draws itself (timeline,
 * gitGraph, etc.) and explicitly sets `darkMode` plus surface/note/grid/row variables so every
 * Mermaid diagram kind follows light and dark themes.
 */
export function readMermaidThemeVariables(darkOverride?: boolean): MermaidThemeVariables {
  const documentDark = darkOverride ?? isDocumentDarkMode()
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return {
      darkMode: documentDark,
      fontFamily: DEFAULT_STANDALONE_MERMAID_FONT_FAMILY,
      fontSize: '12px',
    }
  }
  const style = getComputedStyle(document.documentElement)
  const resolver = createCssColorResolver({
    root: document.documentElement,
    resolveVar: (name) => style.getPropertyValue(name).trim(),
  })
  try {
    const token = (name: string) => {
      const raw = style.getPropertyValue(name).trim()
      return raw ? (resolver.resolve(raw) ?? '') : ''
    }
    const surface = token('--bg-surface')
    const subtle = token('--bg-subtle')
    const text = token('--text-primary')
    const text2 = token('--text-secondary')
    const line = token('--border-default')
    const strongLine = token('--border-strong')
    const nodeBg = token('--diagram-node-bg') || surface
    const nodeBorder = token('--diagram-node-border') || line
    const primaryBg = token('--diagram-primary-bg') || surface
    const primaryBorder = token('--diagram-primary-border') || nodeBorder
    const primaryInk = token('--diagram-primary-ink') || text
    const clusterBg = token('--diagram-cluster-bg') || subtle
    const edge = token('--diagram-edge') || strongLine
    const labelBg = token('--diagram-label-bg') || token('--bg-app') || surface
    const resolvedBackground = labelBg || surface
    const darkMode =
      (resolvedBackground ? isDarkColorValue(resolvedBackground) : null) ?? documentDark
    const rawFontFamily =
      (document.body && getComputedStyle(document.body).fontFamily) || 'sans-serif'
    const fontFamily = resolveStandaloneMermaidFontFamily(rawFontFamily, readPageFontFamilies())
    const hasResolvedPalette = Boolean(primaryBg || labelBg || surface)
    const replyTheme = resolveReplyDiagramTheme(darkMode, {
      bg: labelBg || undefined,
      text: text || undefined,
      text2: text2 || undefined,
      edge: edge || undefined,
      rule: nodeBorder || undefined,
    })
    return {
      ...(hasResolvedPalette ? fallbackPaletteVars(replyTheme) : {}),
      darkMode,
      background: labelBg,
      mainBkg: primaryBg,
      primaryColor: primaryBg,
      secondaryColor: nodeBg,
      tertiaryColor: clusterBg,
      primaryBorderColor: primaryBorder,
      secondaryBorderColor: nodeBorder,
      tertiaryBorderColor: nodeBorder,
      nodeBorder: primaryBorder,
      clusterBkg: clusterBg,
      clusterBorder: clusterBg,
      primaryTextColor: primaryInk,
      secondaryTextColor: text,
      tertiaryTextColor: text,
      textColor: text,
      titleColor: text,
      labelColor: text,
      labelBackground: labelBg,
      edgeLabelBackground: labelBg,
      lineColor: edge,
      arrowheadColor: edge,
      noteBkgColor: nodeBg,
      noteTextColor: text,
      noteBorderColor: nodeBorder,
      activationBorderColor: nodeBorder,
      sequenceNumberColor: labelBg,
      altSectionBkgColor: labelBg,
      excludeBkgColor: clusterBg,
      gridColor: nodeBorder,
      doneTaskBkgColor: nodeBg,
      doneTaskBorderColor: nodeBorder,
      taskTextClickableColor: primaryInk,
      rowOdd: nodeBg,
      rowEven: clusterBg,
      attributeBackgroundColorOdd: nodeBg,
      attributeBackgroundColorEven: clusterBg,
      pieStrokeColor: labelBg || nodeBorder,
      pieOuterStrokeColor: nodeBorder,
      branchLabelColor: text,
      emUiFill: nodeBg,
      emUiStroke: nodeBorder,
      emSwimlaneBackgroundOdd: clusterBg,
      emSwimlaneBackgroundStroke: nodeBorder,
      fontFamily,
      fontSize: '12px',
    }
  } finally {
    resolver.dispose()
  }
}

export interface MermaidThemeSnapshot {
  dark: boolean
  theme: Theme | null
  fonts: SettingsFile['appearance']['fonts']
  styleKey: string
  variables: MermaidThemeVariables
  themeKey: string
}

let cachedThemeSnapshot: MermaidThemeSnapshot | null = null

/** Clears the memoized theme token snapshot so the next render re-reads live CSS variables. */
export function invalidateMermaidThemeSnapshot(): void {
  cachedThemeSnapshot = null
}

/**
 * Memoizes resolved CSS tokens by `(dark, theme, fonts, styleKey)` so remounting diagrams across
 * session switches avoids redundant `getComputedStyle` calls while keeping cache keys
 * theme-isolated across color-mode, custom-theme, and font changes.
 */
export function getMermaidThemeSnapshot(
  dark: boolean,
  theme: Theme | null,
  fonts: SettingsFile['appearance']['fonts'],
  styleKey = '',
): MermaidThemeSnapshot {
  if (
    cachedThemeSnapshot &&
    cachedThemeSnapshot.dark === dark &&
    cachedThemeSnapshot.theme === theme &&
    cachedThemeSnapshot.fonts === fonts &&
    cachedThemeSnapshot.styleKey === styleKey
  ) {
    return cachedThemeSnapshot
  }
  const variables = readMermaidThemeVariables(dark)
  cachedThemeSnapshot = {
    dark,
    theme,
    fonts,
    styleKey,
    variables,
    themeKey: mermaidThemeKey(variables),
  }
  return cachedThemeSnapshot
}

/** Refreshes the memoized theme snapshot from live computed styles if they diverged. */
export function refreshMermaidThemeSnapshot(
  dark: boolean,
  theme: Theme | null,
  fonts: SettingsFile['appearance']['fonts'],
  styleKey = '',
): MermaidThemeSnapshot {
  const variables = readMermaidThemeVariables(dark)
  const themeKey = mermaidThemeKey(variables)
  cachedThemeSnapshot = { dark, theme, fonts, styleKey, variables, themeKey }
  return cachedThemeSnapshot
}

/**
 * The diagram as a picture: an `<img>` runs none of the SVG's scripts and loads nothing it
 * references. Mermaid sizes its SVG to its container, so the picture takes the size its view box
 * gives it instead. `xml` is the same SVG on a page of the theme's background, for the saved file,
 * while `viewXml` stays transparent for the thread and frameless canvas viewer.
 */
export function pictureOf(svg: string, background: string): MermaidRenderResult {
  // Labels with a line break are HTML inside the SVG, with a bare `<br>` that XML parsing rejects,
  // so it is read as HTML and written back as XML.
  const root = new DOMParser().parseFromString(svg, 'text/html').body.querySelector('svg')
  if (!root) return { error: 'The output holds no SVG.' }
  const [x = 0, y = 0, width, height] = (root.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  if (!width || !height) return { error: 'The SVG has no usable view box.' }
  // Prevent subpixel glyph rounding or fractional DPI scaling from slicing off label edges inside
  // tightly sized Mermaid `<foreignObject>` containers.
  for (const foreignObject of root.querySelectorAll('foreignObject')) {
    if (!foreignObject.hasAttribute('overflow')) {
      foreignObject.setAttribute('overflow', 'visible')
    }
  }
  root.setAttribute('width', String(width))
  root.setAttribute('height', String(height))
  root.removeAttribute('style')
  const viewXml = new XMLSerializer().serializeToString(root)
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(viewXml)}`
  if (background) {
    const page = root.ownerDocument.createElementNS(SVG_NS, 'rect')
    page.setAttribute('x', String(x))
    page.setAttribute('y', String(y))
    page.setAttribute('width', String(width))
    page.setAttribute('height', String(height))
    page.setAttribute('fill', background)
    // The diagram's own styles may name `rect`.
    page.setAttribute('style', `fill: ${background}`)
    root.prepend(page)
  }
  return { url, width, xml: new XMLSerializer().serializeToString(root), viewXml }
}

interface CacheEntry {
  picture: MermaidPicture
  bytes: number
}

/** Bounded LRU cache for rendered Mermaid SVG pictures, capped by both entry count and bytes. */
export class MermaidPictureCache {
  private readonly entries = new Map<string, CacheEntry>()
  private totalBytes = 0

  constructor(private readonly getLimits: () => MermaidCacheLimits = defaultCacheLimits) {}

  get size(): number {
    return this.entries.size
  }

  get bytes(): number {
    return this.totalBytes
  }

  get(key: string): MermaidPicture | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.picture
  }

  set(key: string, picture: MermaidPicture): boolean {
    const { maxEntries, maxBytes } = this.getLimits()
    const bytes = estimatePictureBytes(picture)
    if (maxEntries <= 0 || maxBytes <= 0 || bytes > maxBytes) {
      return false
    }
    this.delete(key)
    this.entries.set(key, { picture, bytes })
    this.totalBytes += bytes
    while (
      (this.entries.size > maxEntries || this.totalBytes > maxBytes) &&
      this.entries.size > 0
    ) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
    return true
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key)
    if (!entry) return false
    this.entries.delete(key)
    this.totalBytes -= entry.bytes
    return true
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }
}

export interface MermaidRenderRequest {
  code: string
  themeKey: string
  variables: MermaidThemeVariables
  place?: MermaidPlace
}

export interface MermaidRenderHandle {
  promise: Promise<MermaidRenderResult>
  cancel: () => void
}

export interface MermaidRendererDeps {
  renderSvg: (
    id: string,
    code: string,
    variables: MermaidThemeVariables,
    themeKey: string,
    place?: MermaidPlace,
  ) => Promise<{ svg: string }>
  toPicture?: (svg: string, background: string) => MermaidRenderResult
  schedule?: (run: () => void) => () => void
  limits?: () => MermaidCacheLimits
  cleanupTempNodes?: (renderId: string) => void
}

interface PendingJob {
  key: string
  code: string
  themeKey: string
  variables: MermaidThemeVariables
  place?: MermaidPlace
  subscribers: number
  started: boolean
  cancelled: boolean
  promise: Promise<MermaidRenderResult>
  resolve: (result: MermaidRenderResult) => void
}

const CANCELLED_RESULT: MermaidRenderResult = { error: 'Cancelled' }

/**
 * Yields at least one animation frame so session switches paint first, then runs during an idle
 * window (with a short deadline fallback so diagrams still appear promptly while streaming).
 */
function scheduleNonBlocking(run: () => void): () => void {
  let cancelled = false
  let cancelIdle: (() => void) | null = null

  const runWhenIdle = (): void => {
    if (cancelled) return
    if (typeof requestIdleCallback === 'function') {
      const idleId = requestIdleCallback(
        () => {
          cancelIdle = null
          if (!cancelled) run()
        },
        { timeout: IDLE_TIMEOUT_MS },
      )
      cancelIdle = () => cancelIdleCallback(idleId)
      return
    }
    const timer = setTimeout(() => {
      cancelIdle = null
      if (!cancelled) run()
    }, 0)
    cancelIdle = () => clearTimeout(timer)
  }

  if (typeof requestAnimationFrame === 'function') {
    const rafId = requestAnimationFrame(runWhenIdle)
    return () => {
      cancelled = true
      cancelAnimationFrame(rafId)
      cancelIdle?.()
      cancelIdle = null
    }
  }

  const timer = setTimeout(runWhenIdle, 0)
  return () => {
    cancelled = true
    clearTimeout(timer)
    cancelIdle?.()
    cancelIdle = null
  }
}

function defaultCleanupTempNodes(renderId: string): void {
  if (typeof document === 'undefined') return
  document.getElementById(`d${renderId}`)?.remove()
  document.getElementById(renderId)?.remove()
}

export function buildMermaidConfig(variables: MermaidThemeVariables): MermaidConfig {
  const themeVariables = sanitizeMermaidThemeVariables(variables)
  if (themeVariables.darkMode === undefined) {
    const backgroundCandidate =
      (typeof themeVariables.background === 'string' && themeVariables.background) ||
      (typeof themeVariables.primaryColor === 'string' && themeVariables.primaryColor) ||
      (typeof themeVariables.mainBkg === 'string' && themeVariables.mainBkg) ||
      ''
    const inferredDark = backgroundCandidate ? isDarkColorValue(backgroundCandidate) : null
    if (inferredDark !== null) {
      themeVariables.darkMode = inferredDark
    }
  }
  const hasPaletteColors =
    typeof themeVariables.primaryColor === 'string' ||
    typeof themeVariables.mainBkg === 'string' ||
    typeof themeVariables.background === 'string'
  const theme = !hasPaletteColors && themeVariables.darkMode === true ? 'dark' : 'base'
  const fontFamily =
    (typeof themeVariables.fontFamily === 'string' && themeVariables.fontFamily) ||
    DEFAULT_STANDALONE_MERMAID_FONT_FAMILY
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme,
    // Override @streamdown/mermaid's default `fontFamily: 'monospace'` so `--mermaid-font-family`
    // and diagram renderers that read top-level `config.fontFamily` match `themeVariables`.
    fontFamily,
    themeVariables,
    themeCSS:
      '.node rect, .node polygon { rx: 10px; ry: 10px; } .cluster rect { rx: 14px; ry: 14px; stroke: none; } .grid .tick line, .grid path { stroke-opacity: 0.28; }',
    flowchart: { htmlLabels: false, padding: 14 },
  }
}

/**
 * Creates an isolated Mermaid render coordinator with bounded LRU caching, in-flight deduplication,
 * and a non-blocking serial execution queue to avoid global Mermaid config races and main-thread
 * stalls when switching sessions.
 */
export function createMermaidRenderer(deps: MermaidRendererDeps) {
  const cache = new MermaidPictureCache(deps.limits ?? defaultCacheLimits)
  const toPicture = deps.toPicture ?? pictureOf
  const schedule = deps.schedule ?? scheduleNonBlocking
  const cleanupTempNodes = deps.cleanupTempNodes ?? defaultCleanupTempNodes

  const inFlight = new Map<string, PendingJob>()
  const queue: PendingJob[] = []
  let running = false
  let cancelScheduledDrain: (() => void) | null = null
  let nextRenderId = 0

  function scheduleDrain(): void {
    if (running || cancelScheduledDrain || queue.length === 0) return
    cancelScheduledDrain = schedule(() => {
      cancelScheduledDrain = null
      void drainNext()
    })
  }

  async function drainNext(): Promise<void> {
    if (running) return
    const job = queue.shift()
    if (!job) return
    if (job.cancelled) {
      scheduleDrain()
      return
    }

    running = true
    job.started = true
    let activeRenderId: string | null = null
    let result: MermaidRenderResult
    try {
      const { value: rendered, renderId } = await renderWithMermaidFallback({
        code: job.code,
        allocateId: () => `${MERMAID_RENDER_ID_PREFIX}${++nextRenderId}`,
        render: (id, source) => deps.renderSvg(id, source, job.variables, job.themeKey, job.place),
        cleanupTempNodes,
      })
      activeRenderId = renderId
      const rawBackground =
        typeof job.variables.background === 'string' ? job.variables.background : ''
      const background = rawBackground ? (normalizeCssColor(rawBackground) ?? rawBackground) : ''
      result = toPicture(rendered.svg, background)
      if (!('error' in result)) {
        cache.set(job.key, result)
      }
    } catch (error: unknown) {
      result = { error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (activeRenderId) cleanupTempNodes(activeRenderId)
      if (inFlight.get(job.key) === job) {
        inFlight.delete(job.key)
      }
      running = false
    }

    job.resolve(result)
    if (queue.length > 0) {
      scheduleDrain()
    }
  }

  function getCached(
    code: string,
    themeKey: string,
    place?: MermaidPlace,
  ): MermaidPicture | undefined {
    return cache.get(mermaidCacheKey(code, themeKey, place))
  }

  function request({
    code,
    themeKey,
    variables,
    place,
  }: MermaidRenderRequest): MermaidRenderHandle {
    const key = mermaidCacheKey(code, themeKey, place)
    const cached = cache.get(key)
    if (cached) {
      return {
        promise: Promise.resolve(cached),
        cancel: () => {},
      }
    }

    let job = inFlight.get(key)
    if (!job) {
      let resolveJob!: (result: MermaidRenderResult) => void
      const promise = new Promise<MermaidRenderResult>((resolve) => {
        resolveJob = resolve
      })
      job = {
        key,
        code,
        themeKey,
        variables,
        place,
        subscribers: 0,
        started: false,
        cancelled: false,
        promise,
        resolve: resolveJob,
      }
      inFlight.set(key, job)
      queue.push(job)
      scheduleDrain()
    }

    job.subscribers += 1
    let active = true
    const targetJob = job

    return {
      promise: targetJob.promise,
      cancel: () => {
        if (!active) return
        active = false
        targetJob.subscribers -= 1
        if (targetJob.subscribers > 0 || targetJob.started || targetJob.cancelled) return
        targetJob.cancelled = true
        if (inFlight.get(key) === targetJob) {
          inFlight.delete(key)
        }
        const index = queue.indexOf(targetJob)
        if (index >= 0) queue.splice(index, 1)
        if (queue.length === 0 && cancelScheduledDrain) {
          cancelScheduledDrain()
          cancelScheduledDrain = null
        }
        targetJob.resolve(CANCELLED_RESULT)
      },
    }
  }

  function clear(): void {
    cache.clear()
    for (const job of queue.splice(0, queue.length)) {
      job.cancelled = true
      if (inFlight.get(job.key) === job) {
        inFlight.delete(job.key)
      }
      job.resolve(CANCELLED_RESULT)
    }
    if (cancelScheduledDrain) {
      cancelScheduledDrain()
      cancelScheduledDrain = null
    }
  }

  return {
    getCached,
    request,
    clear,
    cache,
    inFlightCount: () => inFlight.size,
    queueLength: () => queue.length,
  }
}

let textMeasureCtx: CanvasRenderingContext2D | null | undefined

function getTextMeasureContext(): CanvasRenderingContext2D | null {
  if (textMeasureCtx !== undefined) return textMeasureCtx
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    textMeasureCtx = null
    return null
  }
  try {
    textMeasureCtx = document.createElement('canvas').getContext('2d')
  } catch {
    textMeasureCtx = null
  }
  return textMeasureCtx
}

function createTextMeasurer(fontFamily: string): TextMeasureFn | undefined {
  const ctx = getTextMeasureContext()
  if (!ctx) return undefined
  return (text, size, weight) => {
    ctx.font = `${weight} ${size}px ${fontFamily}`
    return ctx.measureText(text).width
  }
}

const plugin = createMermaidPlugin()
type MermaidPluginInstance = ReturnType<typeof plugin.getMermaid>

// @streamdown/mermaid v1.0.6 creates a fresh default-theme instance whenever getMermaid() is
// called without a config. Retain the configured instance per themeKey so subsequent diagrams
// and syntax-fallback retries keep Kettu's resolved light/dark theme config.
let activePlugin: { themeKey: string; mermaid: MermaidPluginInstance } | null = null

async function tryCustomMermaidRender(
  code: string,
  variables: MermaidThemeVariables,
  place?: MermaidPlace,
): Promise<{ svg: string } | null> {
  // Custom rendering needs a browser DOM for Mermaid's parser (DOMPurify). In synthetic Node test
  // environments without a real DOM, skip straight to the configured plugin renderer.
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null
  }
  const mod = await import('virtual:kettu-mermaid')
  const mermaid = mod.default
  if (!mermaid || typeof mermaid.parse !== 'function') return null
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' })
  try {
    await mermaid.parse(code)
  } catch (error) {
    // Propagate syntax errors so renderWithMermaidFallback can rewrite unquoted labels and retry.
    if (isMermaidSyntaxError(error)) throw error
    return null
  }
  try {
    const diagram = await mermaid.mermaidAPI.getDiagramFromText(code)
    const fontFamily =
      (typeof variables.fontFamily === 'string' && variables.fontFamily) ||
      DEFAULT_STANDALONE_MERMAID_FONT_FAMILY
    const theme = replyThemeFromVariables(variables)
    const resolver = createCssColorResolver()
    try {
      const rendered = renderReplyMermaid(diagram, {
        theme,
        fontFamily,
        ...place,
        measureText: createTextMeasurer(fontFamily),
        resolveColor: (raw) => resolver.resolve(raw),
      })
      return rendered ? { svg: rendered.svg } : null
    } finally {
      resolver.dispose()
    }
  } catch {
    return null
  }
}

const defaultRenderer = createMermaidRenderer({
  renderSvg: async (id, code, variables, themeKey, place) => {
    const custom = await tryCustomMermaidRender(code, variables, place)
    if (custom) return custom
    if (!activePlugin || activePlugin.themeKey !== themeKey) {
      activePlugin = {
        themeKey,
        mermaid: plugin.getMermaid(buildMermaidConfig(variables)),
      }
    }
    return await activePlugin.mermaid.render(id, code)
  },
})

/** Synchronously reads a cached rendered picture, refreshing its LRU position on hit. */
export function getCachedMermaidPicture(
  code: string,
  themeKey: string,
  place?: MermaidPlace,
): MermaidPicture | undefined {
  return defaultRenderer.getCached(code, themeKey, place)
}

/** Queues or deduplicates a Mermaid render request, returning a cancellable handle. */
export function requestMermaidPicture(request: MermaidRenderRequest): MermaidRenderHandle {
  return defaultRenderer.request(request)
}

/** Test-only helper to inspect, prime, or reset the module-level Mermaid cache. */
export const _mermaidRenderForTests = {
  size: () => defaultRenderer.cache.size,
  bytes: () => defaultRenderer.cache.bytes,
  inFlightCount: () => defaultRenderer.inFlightCount(),
  queueLength: () => defaultRenderer.queueLength(),
  seed: (code: string, themeKey: string, picture: MermaidPicture, place?: MermaidPlace) =>
    defaultRenderer.cache.set(mermaidCacheKey(code, themeKey, place), picture),
  clear: () => {
    defaultRenderer.clear()
    activePlugin = null
    cachedThemeSnapshot = null
    textMeasureCtx = undefined
  },
}
