import { useId, useMemo, useState, useSyncExternalStore } from 'react'
import { Download01Icon, SourceCodeIcon, Sun03Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  replySvgPaletteVars,
  replySvgThemeCss,
  type ReplyDiagramTheme,
} from '@shared/diagram/reply-palette'
import { useDark } from '@renderer/hooks/use-dark'
import { bytes } from '@renderer/lib/format'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { useThemesStore } from '@renderer/stores/themes'
import { TurnDots } from '../turn-dots'
import {
  BlockAction,
  BlockCopy,
  BlockFrame,
  BlockPicture,
  BlockSpacer,
  PreviewSourceSwitch,
} from './block-frame'
import { CodeBody } from './code-body'
import { fenceFileName } from './code-meta'
import { CodeFrame, type BlockProps } from './code-frame'
import { downloadText } from './download'
import { readReplyDiagramTheme } from './reply-diagram-theme'
import { openPicture } from './open-picture'

const SVG_NS = 'http://www.w3.org/2000/svg'
const PALETTE_VAR_RE = /--(?:kettu|diagram)-[a-z0-9-]+/i
const NON_DRAWABLE_TAGS = new Set(['defs', 'title', 'desc', 'style', 'metadata'])

let svgStyleVersion = 0
const svgStyleListeners = new Set<() => void>()
let stopSvgStyleWatch: (() => void) | null = null

function subscribeSvgStyle(listener: () => void): () => void {
  svgStyleListeners.add(listener)
  stopSvgStyleWatch ??= onThemeStyleChange(() => {
    svgStyleVersion += 1
    for (const notify of [...svgStyleListeners]) notify()
  })
  return () => {
    svgStyleListeners.delete(listener)
    if (svgStyleListeners.size === 0 && stopSvgStyleWatch) {
      stopSvgStyleWatch()
      stopSvgStyleWatch = null
    }
  }
}

function getSvgStyleVersion(): number {
  return svgStyleVersion
}

interface Picture {
  url: string
  xml: string
  width: number | null
  title: string | null
  needsPaper: boolean
  themed: boolean
}

function resolvePaletteVar(raw: string, paletteVars?: Readonly<Record<string, string>>): string {
  if (!paletteVars || !raw.includes('var(')) return raw
  return raw.replace(
    /var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)/gi,
    (whole, name: string, fallback: string | undefined) => {
      const resolved = paletteVars[name.toLowerCase()]
      if (resolved) return resolved
      return fallback?.trim() ?? whole
    },
  )
}

function colorLuminance(
  raw: string | null,
  paletteVars?: Readonly<Record<string, string>>,
): number | null {
  if (!raw) return null
  const value = resolvePaletteVar(raw, paletteVars).trim().toLowerCase()
  if (!value || value === 'none' || value === 'transparent' || value.startsWith('url(')) return null
  if (value === 'black') return 0
  if (value === 'white') return 1
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value)
  if (hex) {
    const digits = hex[1]!
    const [r = 0, g = 0, b = 0] =
      digits.length === 3
        ? digits.split('').map((c) => parseInt(c + c, 16))
        : [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16))
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255
  }
  const rgb = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/.exec(value)
  if (rgb) {
    return (0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])) / 255
  }
  return null
}

function styleProp(style: string | null, prop: string): string | null {
  if (!style) return null
  const match = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i').exec(style)
  return match?.[1]?.trim() ?? null
}

function canvasDimensions(svg: SVGSVGElement): { vbW: number; vbH: number } {
  const [, , vbW = 0, vbH = 0] = (svg.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  if (vbW > 0 && vbH > 0) return { vbW, vbH }
  const w = parseCssLengthPx(svg.getAttribute('width')) ?? 0
  const h = parseCssLengthPx(svg.getAttribute('height')) ?? 0
  return { vbW: w, vbH: h }
}

function coversCanvas(rect: Element, vbW: number, vbH: number): boolean {
  const wRaw = (rect.getAttribute('width') ?? '').trim()
  const hRaw = (rect.getAttribute('height') ?? '').trim()
  if (wRaw === '100%' && hRaw === '100%') return true
  if (vbW <= 0 || vbH <= 0) return false
  const w = parseFloat(wRaw)
  const h = parseFloat(hRaw)
  return Number.isFinite(w) && Number.isFinite(h) && w >= vbW * 0.92 && h >= vbH * 0.92
}

function scanInkTone(
  svg: SVGSVGElement,
  skip: ReadonlySet<Element>,
  paletteVars?: Readonly<Record<string, string>>,
): { hasDark: boolean; hasLight: boolean } {
  let hasDark = false
  let hasLight = false
  const shapes = svg.querySelectorAll('path, rect, circle, ellipse, line, polyline, polygon, text')
  for (const node of shapes) {
    if (skip.has(node)) continue
    const style = node.getAttribute('style')
    const fill = node.getAttribute('fill') ?? styleProp(style, 'fill')
    const stroke = node.getAttribute('stroke') ?? styleProp(style, 'stroke')
    for (const candidate of [fill, stroke]) {
      const lum = colorLuminance(candidate, paletteVars)
      if (lum === null) continue
      if (lum < 0.34) hasDark = true
      else if (lum > 0.72) hasLight = true
    }
    if (!fill && !stroke && /^(?:path|text|polygon|circle|ellipse)$/i.test(node.tagName)) {
      // Unstyled SVG shapes default to solid black fill.
      hasDark = true
    }
  }
  return { hasDark, hasLight }
}

/**
 * Strips redundant outer canvas background and border frames from agent-authored SVGs so diagrams
 * sit transparently and borderlessly in prose, while preserving intentional dark-card SVGs in
 * light mode and single-shape illustrations.
 */
function stripOuterFrame(
  svg: SVGSVGElement,
  dark: boolean,
  paletteVars?: Readonly<Record<string, string>>,
): void {
  const { vbW, vbH } = canvasDimensions(svg)
  const drawables = [...svg.children].filter(
    (child) => !NON_DRAWABLE_TAGS.has(child.tagName.toLowerCase()),
  )
  // Strip outer border/background inline styles on the root `<svg>` unless it's a dark backdrop
  // protecting light-only foreground artwork in light mode.
  const rootStyle = svg.getAttribute('style')
  if (rootStyle) {
    const rootBg = styleProp(rootStyle, 'background-color') ?? styleProp(rootStyle, 'background')
    const bgLum = colorLuminance(rootBg, paletteVars)
    const { hasDark, hasLight } = scanInkTone(svg, new Set(), paletteVars)
    const keepDarkCard = !dark && bgLum !== null && bgLum < 0.35 && hasLight && !hasDark
    if (!keepDarkCard) {
      const cleaned = rootStyle
        .split(';')
        .map((part) => part.trim())
        .filter(
          (part) =>
            part !== '' &&
            !/^(?:background(?:-color)?|border(?:-[a-z-]+)?|box-shadow)\s*:/i.test(part),
        )
        .join('; ')
      if (cleaned) svg.setAttribute('style', cleaned)
      else svg.removeAttribute('style')
    }
  }

  if (drawables.length < 3) return

  const candidates: Element[] = []
  for (const child of drawables) {
    if (child.tagName.toLowerCase() !== 'rect' || !coversCanvas(child, vbW, vbH)) break
    candidates.push(child)
  }
  const last = drawables.at(-1)
  if (
    last &&
    !candidates.includes(last) &&
    last.tagName.toLowerCase() === 'rect' &&
    coversCanvas(last, vbW, vbH)
  ) {
    const fill = (last.getAttribute('fill') ?? styleProp(last.getAttribute('style'), 'fill') ?? '')
      .trim()
      .toLowerCase()
    if (fill === 'none' || fill === 'transparent') candidates.push(last)
  }
  if (candidates.length === 0) return

  const skip = new Set<Element>(candidates)
  const { hasDark, hasLight } = scanInkTone(svg, skip, paletteVars)
  for (const rect of candidates) {
    const style = rect.getAttribute('style')
    const rawFill = (rect.getAttribute('fill') ?? styleProp(style, 'fill') ?? '').trim()
    const lowerFill = rawFill.toLowerCase()
    if (lowerFill.startsWith('url(')) continue
    if (lowerFill === 'none' || lowerFill === 'transparent') {
      rect.remove()
      continue
    }
    const lum = colorLuminance(rawFill, paletteVars)
    if (lum === null) continue
    // Strip light canvas backdrops unless inner artwork is exclusively light ink, and strip dark
    // backdrops in dark mode so diagrams sit directly on the thread surface.
    const stripLight = lum >= 0.82 && (hasDark || !hasLight)
    const stripDark = dark && lum <= 0.22
    if (stripLight || stripDark) {
      rect.remove()
    }
  }
}

/**
 * Checks whether an SVG relies on dark strokes/fills without an explicit backdrop, so dark mode
 * can automatically place it on a soft paper sheet without harsh framing.
 */
function needsDarkPaper(
  svg: SVGSVGElement,
  paletteVars?: Readonly<Record<string, string>>,
): boolean {
  const rootBg =
    styleProp(svg.getAttribute('style'), 'background-color') ??
    styleProp(svg.getAttribute('style'), 'background')
  if (rootBg && !/^(?:none|transparent)$/i.test(rootBg)) return false

  const { vbW, vbH } = canvasDimensions(svg)
  const firstRect = svg.querySelector(':scope > rect')
  if (firstRect && coversCanvas(firstRect, vbW, vbH)) {
    const fill =
      firstRect.getAttribute('fill') ?? styleProp(firstRect.getAttribute('style'), 'fill')
    if (fill && !/^(?:none|transparent)$/i.test(fill.trim())) return false
  }

  const { hasDark, hasLight } = scanInkTone(svg, new Set(), paletteVars)
  return hasDark && !hasLight
}

/**
 * The block's first `<svg>`, as a `data:` URL. The HTML parser takes what agents write for a web
 * page, such as a missing `xmlns`, `&nbsp;` or a stray `&`, which an image's strict XML parser
 * rejects; serializing gives it back as XML. Strips redundant outer canvas frames and injects
 * Kettu's theme-aware palette variables when referenced.
 */
function pictureOf(code: string, replyTheme: ReplyDiagramTheme): Picture | null {
  const svg = new DOMParser().parseFromString(code, 'text/html').querySelector('svg')
  if (!svg) return null
  const width = sizeOf(svg)
  const themed = PALETTE_VAR_RE.test(code)
  const paletteVars = themed ? replySvgPaletteVars(replyTheme) : undefined
  stripOuterFrame(svg, replyTheme.dark, paletteVars)
  if (themed) {
    const styleEl = svg.ownerDocument.createElementNS(SVG_NS, 'style')
    styleEl.textContent = replySvgThemeCss(replyTheme)
    svg.prepend(styleEl)
  }
  const needsPaper = themed ? false : needsDarkPaper(svg, paletteVars)
  const xml = new XMLSerializer().serializeToString(svg)
  return {
    url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`,
    xml,
    width,
    title: svg.querySelector('title')?.textContent?.trim() || null,
    needsPaper,
    themed,
  }
}

const CSS_LENGTH_RE = /^\s*(\d+\.?\d*|\.\d+)\s*([a-z]*)\s*$/i

/** Whether an attribute gives an image a size of its own: a length, never a percentage. */
function isLength(value: string | null): boolean {
  return value !== null && CSS_LENGTH_RE.test(value) && parseFloat(value) > 0
}

/** Converts an absolute CSS length attribute to CSS pixels, or returns null for relative units. */
function parseCssLengthPx(value: string | null): number | null {
  if (value === null) return null
  const match = CSS_LENGTH_RE.exec(value)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  switch (match[2]!.toLowerCase()) {
    case '':
    case 'px':
      return amount
    case 'pt':
      return (amount * 96) / 72
    case 'pc':
      return amount * 16
    case 'in':
      return amount * 96
    case 'cm':
      return (amount * 96) / 2.54
    case 'mm':
      return (amount * 96) / 25.4
    case 'q':
      return (amount * 96) / 101.6
    default:
      return null
  }
}

/**
 * Gives an `<svg>` with neither a width nor a height the size of its view box, or a browser's 300
 * by 150 without one: as an image it would otherwise have no size and shrink to nothing in a box
 * that takes the picture's width. Returns the resolved intrinsic CSS pixel width when known.
 */
function sizeOf(svg: SVGSVGElement): number | null {
  const [, , viewWidth = 0, viewHeight = 0] = (svg.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  const rawWidth = svg.getAttribute('width')
  const rawHeight = svg.getAttribute('height')
  if (!isLength(rawWidth) && !isLength(rawHeight)) {
    const boxed = viewWidth > 0 && viewHeight > 0
    const width = boxed ? viewWidth : 300
    const height = boxed ? viewHeight : 150
    svg.setAttribute('width', String(width))
    svg.setAttribute('height', String(height))
    return width
  }
  const widthPx = parseCssLengthPx(rawWidth)
  if (widthPx !== null) return widthPx
  const heightPx = parseCssLengthPx(rawHeight)
  if (heightPx !== null && viewWidth > 0 && viewHeight > 0) {
    return (heightPx * viewWidth) / viewHeight
  }
  return null
}

/**
 * An `svg` code block, shown transparently in prose once complete, its source a click away.
 * The picture is an `<img>`, so none of its scripts run and nothing it references loads. While
 * streaming, a compact placeholder avoids layout jumps; redundant outer frames are stripped,
 * Kettu palette variables resolve to the active light/dark theme, and dark-stroke legacy SVGs
 * receive a soft paper sheet in dark mode with a one-click backdrop toggle.
 */
export function SvgBlock(props: BlockProps) {
  const { code, language, meta, isIncomplete } = props
  const { t } = useTranslation('session')
  const dark = useDark()
  const theme = useThemesStore((s) => s.shown)
  const themeRevision = useThemesStore((s) => s.revision)
  const styleVersion = useSyncExternalStore(
    subscribeSvgStyle,
    getSvgStyleVersion,
    getSvgStyleVersion,
  )
  const key = `svg:${useId()}`
  const [source, setSource] = useState(false)
  const [peekSource, setPeekSource] = useState(false)
  const [paperOverride, setPaperOverride] = useState<boolean | null>(null)
  // The text that failed, so a block whose text changes gets another try.
  const [failed, setFailed] = useState<string | null>(null)
  const picture = useMemo(() => {
    if (isIncomplete || failed === code) return null
    void theme
    void themeRevision
    void styleVersion
    return pictureOf(code, readReplyDiagramTheme(dark))
  }, [code, isIncomplete, failed, dark, theme, themeRevision, styleVersion])
  if (isIncomplete) {
    if (!peekSource) {
      return (
        <div data-block-frame="" className="block-drawing">
          <TurnDots phase="working" />
          <span>{t('block.drawingSvg')}</span>
          <button
            type="button"
            className="block-drawing-toggle"
            onClick={() => setPeekSource(true)}
          >
            {t('block.showSource')}
          </button>
        </div>
      )
    }
    return (
      <BlockFrame
        header={
          <>
            <TurnDots phase="working" />
            <span className="block-frame-lang">svg</span>
            <BlockSpacer />
            <button
              type="button"
              className="block-drawing-toggle"
              onClick={() => setPeekSource(false)}
            >
              {t('block.hideSource')}
            </button>
            <div className="block-frame-tools">
              <BlockCopy text={code} label={t('block.copy')} />
            </div>
          </>
        }
      >
        <CodeBody code={code} language="svg" isIncomplete />
      </BlockFrame>
    )
  }
  if (!picture) return <CodeFrame {...props} />

  const file = fenceFileName(language, meta)
  const name = file ?? picture.title
  const paperOn = dark && (paperOverride ?? picture.needsPaper)
  const download = (
    <BlockAction
      label={t('block.download')}
      onClick={() =>
        downloadText(picture.themed ? picture.xml : code, downloadName(name), 'image/svg+xml')
      }
    >
      <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
    </BlockAction>
  )
  if (!source) {
    return (
      <BlockPicture
        src={picture.url}
        width={picture.width ?? undefined}
        naturalWidth={picture.width ?? undefined}
        alt={picture.title ?? t('svg.alt')}
        data-viewer-key={key}
        paper={paperOn}
        open={{
          label: t('media.openLarger'),
          onOpen: (from) =>
            openPicture({
              key,
              xml: picture.xml,
              name: name ? downloadName(name) : null,
              alt: picture.title ?? t('svg.alt'),
              from,
              paper: paperOn,
            }),
        }}
        onError={() => setFailed(code)}
        actions={
          <>
            {dark && !picture.themed && (
              <BlockAction
                label={t('block.toggleBackdrop')}
                aria-pressed={paperOn}
                onClick={() => setPaperOverride(!paperOn)}
              >
                <HugeiconsIcon icon={Sun03Icon} strokeWidth={1.9} aria-hidden />
              </BlockAction>
            )}
            <BlockAction label={t('block.source')} onClick={() => setSource(true)}>
              <HugeiconsIcon icon={SourceCodeIcon} strokeWidth={1.9} aria-hidden />
            </BlockAction>
            <BlockCopy text={code} label={t('block.copy')} />
            {download}
          </>
        }
      />
    )
  }

  const size = bytes(new TextEncoder().encode(code).length)
  return (
    <BlockFrame
      header={
        <>
          <span className="block-frame-lang">svg</span>
          <span className="block-frame-name" title={name ?? undefined}>
            {name ? `${name} · ${size}` : size}
          </span>
          <BlockSpacer />
          <PreviewSourceSwitch
            source={source}
            onChange={setSource}
            labels={{
              group: t('block.view'),
              preview: t('block.preview'),
              source: t('block.source'),
            }}
          />
          <div className="block-frame-tools">
            <BlockCopy text={code} label={t('block.copy')} />
            {download}
          </div>
        </>
      }
    >
      <CodeBody code={code} language="svg" />
    </BlockFrame>
  )
}

/** A file name for the saved picture: the fence's own, else its title, else a plain one. */
function downloadName(name: string | null): string {
  const base = (name ?? 'image').split(/[\\/]/).pop() || 'image'
  return base.toLowerCase().endsWith('.svg') ? base : `${base.replace(/[^\w.-]+/g, '-')}.svg`
}
