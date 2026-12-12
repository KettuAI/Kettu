import { useId, useMemo, useState } from 'react'
import { Download01Icon, SourceCodeIcon, Sun03Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { CodeBlock } from 'streamdown'
import { useDark } from '@renderer/hooks/use-dark'
import { bytes } from '@renderer/lib/format'
import { TurnDots } from '../turn-dots'
import {
  BlockAction,
  BlockCopy,
  BlockFrame,
  BlockPicture,
  BlockSpacer,
  PreviewSourceSwitch,
} from './block-frame'
import { fenceFileName } from './code-meta'
import { CodeFrame, type BlockProps } from './code-frame'
import { downloadText } from './download'
import { openPicture } from './open-picture'

interface Picture {
  url: string
  xml: string
  width: number | null
  title: string | null
  needsPaper: boolean
}

function colorLuminance(raw: string | null): number | null {
  if (!raw) return null
  const value = raw.trim().toLowerCase()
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

/**
 * Checks whether an SVG relies on dark strokes/fills without an explicit backdrop, so dark mode
 * can automatically place it on a soft paper sheet without harsh framing.
 */
function needsDarkPaper(svg: SVGSVGElement): boolean {
  const rootBg =
    styleProp(svg.getAttribute('style'), 'background-color') ??
    styleProp(svg.getAttribute('style'), 'background')
  if (rootBg && !/^(?:none|transparent)$/i.test(rootBg)) return false

  const [, , vbW = 0, vbH = 0] = (svg.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  const firstRect = svg.querySelector(':scope > rect')
  if (firstRect) {
    const w = firstRect.getAttribute('width') ?? ''
    const h = firstRect.getAttribute('height') ?? ''
    const fill =
      firstRect.getAttribute('fill') ?? styleProp(firstRect.getAttribute('style'), 'fill')
    const fillsCanvas =
      (w === '100%' && h === '100%') ||
      (vbW > 0 && vbH > 0 && parseFloat(w) >= vbW * 0.9 && parseFloat(h) >= vbH * 0.9)
    if (fillsCanvas && fill && !/^(?:none|transparent)$/i.test(fill.trim())) return false
  }

  let hasDark = false
  let hasLight = false
  const shapes = svg.querySelectorAll('path, rect, circle, ellipse, line, polyline, polygon, text')
  for (const node of shapes) {
    const style = node.getAttribute('style')
    const fill = node.getAttribute('fill') ?? styleProp(style, 'fill')
    const stroke = node.getAttribute('stroke') ?? styleProp(style, 'stroke')
    for (const candidate of [fill, stroke]) {
      const lum = colorLuminance(candidate)
      if (lum === null) continue
      if (lum < 0.34) hasDark = true
      else if (lum > 0.72) hasLight = true
    }
    if (!fill && !stroke && /^(?:path|text|polygon|circle|ellipse)$/i.test(node.tagName)) {
      // Unstyled SVG shapes default to solid black fill.
      hasDark = true
    }
  }
  return hasDark && !hasLight
}

/**
 * The block's first `<svg>`, as a `data:` URL. The HTML parser takes what agents write for a web
 * page, such as a missing `xmlns`, `&nbsp;` or a stray `&`, which an image's strict XML parser
 * rejects; serializing gives it back as XML.
 */
function pictureOf(code: string): Picture | null {
  const svg = new DOMParser().parseFromString(code, 'text/html').querySelector('svg')
  if (!svg) return null
  const width = sizeOf(svg)
  const needsPaper = needsDarkPaper(svg)
  const xml = new XMLSerializer().serializeToString(svg)
  return {
    url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`,
    xml,
    width,
    title: svg.querySelector('title')?.textContent?.trim() || null,
    needsPaper,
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
 * streaming, a compact placeholder avoids layout jumps; dark-stroke SVGs automatically receive a
 * soft paper sheet in dark mode with a one-click backdrop toggle.
 */
export function SvgBlock(props: BlockProps) {
  const { code, language, meta, isIncomplete } = props
  const { t } = useTranslation('session')
  const dark = useDark()
  const key = `svg:${useId()}`
  const [source, setSource] = useState(false)
  const [peekSource, setPeekSource] = useState(false)
  const [paperOverride, setPaperOverride] = useState<boolean | null>(null)
  // The text that failed, so a block whose text changes gets another try.
  const [failed, setFailed] = useState<string | null>(null)
  const picture = useMemo(
    () => (isIncomplete || failed === code ? null : pictureOf(code)),
    [code, isIncomplete, failed],
  )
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
        <CodeBlock code={code} language="svg" isIncomplete lineNumbers />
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
      onClick={() => downloadText(code, downloadName(name), 'image/svg+xml')}
    >
      <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
    </BlockAction>
  )
  if (!source) {
    return (
      <BlockPicture
        src={picture.url}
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
            {dark && (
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
      <CodeBlock code={code} language="svg" lineNumbers />
    </BlockFrame>
  )
}

/** A file name for the saved picture: the fence's own, else its title, else a plain one. */
function downloadName(name: string | null): string {
  const base = (name ?? 'image').split(/[\\/]/).pop() || 'image'
  return base.toLowerCase().endsWith('.svg') ? base : `${base.replace(/[^\w.-]+/g, '-')}.svg`
}
