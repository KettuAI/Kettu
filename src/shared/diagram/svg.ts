// A page as an SVG file. It is written only from checked values and escaped words, and holds no
// script, style sheet, link, image or font of its own, so opening it runs and fetches nothing.

import { type PageDrawing, drawPage, roundRect } from './drawing'
import type { DiagramPage } from './format'
import { FONT_SIZE, LABEL_SIZE } from './measure'
import { type DiagramPalette, LIGHT_PALETTE } from './palette'

const MARGIN = 32
const FONTS =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, 'PingFang SC', 'Hiragino Sans', " +
  "'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif"

function escaped(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function n(value: number): string {
  return String(Math.round(value * 100) / 100)
}

export interface DiagramSvg {
  svg: string
  width: number
  height: number
}

/** The page as SVG at its own size, on a ground of its own. */
export function diagramSvg(
  page: DiagramPage,
  palette: DiagramPalette = LIGHT_PALETTE,
  drawing: PageDrawing = drawPage(page),
): DiagramSvg {
  const { bounds } = drawing
  const x = Math.floor(bounds.x - MARGIN)
  const y = Math.floor(bounds.y - MARGIN)
  const width = Math.ceil(bounds.w + 2 * MARGIN)
  const height = Math.ceil(bounds.h + 2 * MARGIN)
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
      `viewBox="${x} ${y} ${width} ${height}" font-family="${FONTS}" font-size="${FONT_SIZE}">`,
    `<title>${escaped(page.name)}</title>`,
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${palette.ground}"/>`,
  ]
  for (const { node, title, strip } of drawing.lanes) {
    const paint = node.color ? palette.colors[node.color] : null
    out.push(
      `<path d="${roundRect(node, 10)}" fill="${palette.lane}" stroke="${paint?.line ?? palette.laneLine}"/>`,
      `<path d="${roundRect(strip, 10)}" fill="${paint?.fill ?? palette.lane}" stroke="${paint?.line ?? palette.laneLine}"/>`,
    )
    for (const { text, x: cx, y: cy, turn } of title) {
      const turned = turn ? ` transform="rotate(${turn} ${n(cx)} ${n(cy)})"` : ''
      out.push(
        `<text x="${n(cx)}" y="${n(cy + FONT_SIZE * 0.35)}" text-anchor="middle" ` +
          `font-weight="600" fill="${palette.text}"${turned}>${escaped(text)}</text>`,
      )
    }
  }
  for (const edge of drawing.edges) {
    const color = edge.edge.color ? palette.colors[edge.edge.color].line : palette.edge
    const dash = edge.edge.dashed ? ' stroke-dasharray="5 4"' : ''
    out.push(`<path d="${edge.line}" fill="none" stroke="${color}" stroke-width="1.5"${dash}/>`)
    if (edge.heads) out.push(`<path d="${edge.heads}" fill="${color}"/>`)
  }
  for (const { node, outline, detail, lines, anchor } of drawing.nodes) {
    const paint = node.color ? palette.colors[node.color] : null
    const line = paint?.line ?? palette.line
    if (outline) {
      const fill = paint?.fill ?? palette.fill
      out.push(`<path d="${outline}" fill="${fill}" stroke="${line}" stroke-width="1.25"/>`)
    }
    if (detail) out.push(`<path d="${detail}" fill="none" stroke="${line}" stroke-width="1.25"/>`)
    const ink = node.shape === 'text' ? (paint?.line ?? palette.muted) : palette.text
    for (const row of lines) {
      if (row.text === '') continue
      out.push(
        `<text x="${n(row.x)}" y="${n(row.y)}" text-anchor="${anchor}" fill="${ink}">` +
          `${escaped(row.text)}</text>`,
      )
    }
  }
  for (const { label } of drawing.edges) {
    if (!label) continue
    out.push(
      `<path d="${roundRect(label, 5)}" fill="${palette.ground}"/>`,
      `<text x="${n(label.x + label.w / 2)}" y="${n(label.y + label.h / 2 + LABEL_SIZE * 0.35)}" ` +
        `text-anchor="middle" font-size="${LABEL_SIZE}" fill="${palette.muted}">` +
        `${escaped(label.text)}</text>`,
    )
  }
  out.push('</svg>', '')
  return { svg: out.join('\n'), width, height }
}

/** The size a picture made here says it has, for turning it into pixels. */
export function svgSize(svg: string): { width: number; height: number } | null {
  const size = /^<svg [^>]*?width="([\d.]+)" height="([\d.]+)"/.exec(svg)
  return size ? { width: Number(size[1]), height: Number(size[2]) } : null
}

/** How many pixels of a PNG stand for one of the page, and the most either side may have. */
export const PNG_SCALE = 2
export const PNG_EDGE = 4096
