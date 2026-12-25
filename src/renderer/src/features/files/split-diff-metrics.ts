// Split-diff font/display-width measurement helpers and center-gutter geometry utilities.

import {
  DEFAULT_SPLIT_METRICS,
  lineDisplayWidth,
  visibleRibbonBounds,
  type SplitDiffLayout,
} from '@shared/split-diff'

export interface DiffRevertControl {
  disabled: boolean
  disabledReason: string | null
  busyIndex: number | null
  onRevert: (changeIndex: number, scrollTop: number) => void
}

export interface DiffPartialControl {
  /** 0-based change indices currently unticked (excluded from the next commit). */
  excluded: ReadonlySet<number>
  /** True while a single-change revert is in flight. */
  busy: boolean
  onToggle: (changeIndex: number) => void
}

export interface MeasuredMetrics {
  rowHeight: number
  foldHeight: number
  padTop: number
  padBottom: number
  padX: number
  gutterWidth: number
  numberWidth: number
  actionSize: number
  charWidth: number
  codeFont: string
  letterSpacing: number
}

export const DEFAULT_MEASURED: MeasuredMetrics = {
  rowHeight: DEFAULT_SPLIT_METRICS.rowHeight,
  foldHeight: DEFAULT_SPLIT_METRICS.foldHeight,
  padTop: DEFAULT_SPLIT_METRICS.padTop,
  padBottom: DEFAULT_SPLIT_METRICS.padBottom,
  padX: 28,
  gutterWidth: DEFAULT_SPLIT_METRICS.gutterWidth,
  numberWidth: DEFAULT_SPLIT_METRICS.numberWidth,
  actionSize: 19,
  charWidth: 7.44,
  codeFont: '12px monospace',
  letterSpacing: 0,
}

let measureCanvasCtx: CanvasRenderingContext2D | null | undefined

function expandTabsForMeasure(line: string, tabSize = 8): string {
  if (!line.includes('\t')) return line
  const parts = line.split('\t')
  let out = ''
  let col = 0
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) {
      const spaces = tabSize - (col % tabSize)
      out += ' '.repeat(spaces)
      col += spaces
    }
    const part = parts[i]!
    out += part
    col += lineDisplayWidth(part, tabSize)
  }
  return out
}

/** Measures rendered width of one candidate line off-DOM via canvas 2D (zero DOM layout work). */
export function measureLineWidthPx(line: string, font: string, letterSpacing: number): number {
  if (line.length === 0 || typeof document === 'undefined') return 0
  if (measureCanvasCtx === undefined) {
    try {
      measureCanvasCtx = document.createElement('canvas').getContext('2d')
    } catch {
      measureCanvasCtx = null
    }
  }
  if (!measureCanvasCtx) return 0
  const expanded = expandTabsForMeasure(line)
  measureCanvasCtx.font = font
  return measureCanvasCtx.measureText(expanded).width + Math.max(0, expanded.length * letterSpacing)
}

export function measureMetrics(root: HTMLElement, probe: HTMLElement | null): MeasuredMetrics {
  const style = getComputedStyle(root)
  const uiScale = parseFloat(style.getPropertyValue('--ui-scale')) || 1
  const spacingScale = parseFloat(style.getPropertyValue('--spacing-scale')) || 1
  const probeStyle = probe ? getComputedStyle(probe) : null
  const codeSize =
    (probeStyle ? parseFloat(probeStyle.fontSize) : NaN) ||
    parseFloat(style.getPropertyValue('--code-size')) ||
    12
  const fontMono =
    (probeStyle && probeStyle.fontFamily) ||
    style.getPropertyValue('--font-mono').trim() ||
    'monospace'
  const letterSpacing =
    (probeStyle && probeStyle.letterSpacing !== 'normal'
      ? parseFloat(probeStyle.letterSpacing)
      : NaN) ||
    parseFloat(style.getPropertyValue('--letter-spacing-code')) ||
    0
  const rowHeight = Math.max(
    14,
    Math.round(
      (probeStyle ? parseFloat(probeStyle.lineHeight) : NaN) ||
        parseFloat(style.getPropertyValue('--code-line-height')) ||
        20,
    ),
  )
  const foldHeight = Math.max(18, Math.round(24 * uiScale))
  const padTop = Math.round(8 * uiScale)
  const padBottom = Math.round(8 * uiScale)
  const resolvedPadLeft = probeStyle ? parseFloat(probeStyle.paddingLeft) : NaN
  const padX = Number.isFinite(resolvedPadLeft)
    ? Math.round(resolvedPadLeft * 2)
    : Math.round(14 * spacingScale) * 2
  const gutterWidth = Math.round(112 * uiScale)
  const numberWidth = Math.round(36 * uiScale)
  const actionSize = Math.max(16, Math.round(19 * uiScale))
  const codeFont = `${codeSize}px ${fontMono}`
  const measuredCell = measureLineWidthPx('0000000000', codeFont, letterSpacing) / 10
  // Monospace glyph advance (~0.602em for JetBrains Mono); small buffer covers subpixel rounding.
  const charWidth = measuredCell > 0 ? measuredCell * 1.02 : codeSize * 0.62
  return {
    rowHeight,
    foldHeight,
    padTop,
    padBottom,
    padX,
    gutterWidth,
    numberWidth,
    actionSize,
    charWidth,
    codeFont,
    letterSpacing,
  }
}

export function sameMetrics(a: MeasuredMetrics, b: MeasuredMetrics): boolean {
  return (
    a.rowHeight === b.rowHeight &&
    a.foldHeight === b.foldHeight &&
    a.padTop === b.padTop &&
    a.padBottom === b.padBottom &&
    a.padX === b.padX &&
    a.gutterWidth === b.gutterWidth &&
    a.numberWidth === b.numberWidth &&
    a.actionSize === b.actionSize &&
    a.codeFont === b.codeFont &&
    Math.abs(a.letterSpacing - b.letterSpacing) < 0.05 &&
    Math.abs(a.charWidth - b.charWidth) < 0.05
  )
}

/** Positions and toggles visibility on mounted revert buttons and commit checkboxes without touching DOM layout. */
export function paintSplitGutterActions(
  container: HTMLElement | null,
  layout: SplitDiffLayout,
  offsetLeft: number,
  offsetRight: number,
  actionSize: number,
  currentChange: number | null,
  hoveredChange: number | null,
  busyIndex: number | null,
  excluded: ReadonlySet<number> | null,
): void {
  if (!container) return
  const halfBtn = Math.floor(actionSize / 2)
  const revertButtons = container.querySelectorAll<HTMLButtonElement>('[data-split-revert-idx]')
  for (let i = 0; i < revertButtons.length; i++) {
    const button = revertButtons[i]!
    const changeIndex = Number(button.dataset.splitRevertIdx)
    const seg = layout.changes[changeIndex]
    if (!seg) continue
    const y = Math.round(seg.yl - offsetLeft + (seg.hl > 0 ? 1 : -halfBtn))
    button.style.transform = `translate3d(0, ${y}px, 0)`
    const visible =
      changeIndex === currentChange || changeIndex === hoveredChange || changeIndex === busyIndex
    button.toggleAttribute('data-visible', visible)
  }
  const checkButtons = container.querySelectorAll<HTMLButtonElement>('[data-split-check-idx]')
  for (let i = 0; i < checkButtons.length; i++) {
    const button = checkButtons[i]!
    const changeIndex = Number(button.dataset.splitCheckIdx)
    const seg = layout.changes[changeIndex]
    if (!seg) continue
    const y = Math.round(seg.yr - offsetRight + (seg.hr > 0 ? 1 : -halfBtn))
    button.style.transform = `translate3d(0, ${y}px, 0)`
    const isExcluded = excluded?.has(changeIndex) ?? false
    const visible = changeIndex === currentChange || changeIndex === hoveredChange || isExcluded
    button.toggleAttribute('data-visible', visible)
  }
}

/** Hit-tests pointer coordinates across both panes and the interpolated center ribbon band. */
export function hitTestSplitChange(
  layout: SplitDiffLayout,
  offsetLeft: number,
  offsetRight: number,
  relX: number,
  relY: number,
  paneWidth: number,
  gutterWidth: number,
  numberWidth: number,
  viewportHeight: number,
  ribbonMarginPx: number,
): number | null {
  const bounds = visibleRibbonBounds(
    layout,
    offsetLeft,
    offsetRight,
    viewportHeight,
    ribbonMarginPx,
  )
  if (!bounds) return null
  const bandLeft = paneWidth + numberWidth
  const bandRight = paneWidth + gutterWidth - numberWidth
  const bandWidth = Math.max(1, bandRight - bandLeft)
  for (let i = bounds[0]; i <= bounds[1]; i++) {
    const seg = layout.segments[i]!
    if (seg.kind !== 'change') continue
    const topL = seg.yl - offsetLeft
    const botL = topL + seg.hl
    const topR = seg.yr - offsetRight
    const botR = topR + seg.hr
    let top: number
    let bot: number
    if (relX <= bandLeft) {
      top = topL
      bot = botL
    } else if (relX >= bandRight) {
      top = topR
      bot = botR
    } else {
      const ratio = (relX - bandLeft) / bandWidth
      top = topL + (topR - topL) * ratio
      bot = botL + (botR - botL) * ratio
    }
    const pad = bot - top < 18 ? Math.ceil((18 - (bot - top)) / 2) : 0
    if (relY >= top - pad && relY <= bot + pad) {
      return seg.changeIndex
    }
  }
  return null
}
