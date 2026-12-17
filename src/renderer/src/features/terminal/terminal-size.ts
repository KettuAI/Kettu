import { DEFAULT_TERMINAL_SIZE } from '@shared/terminal-host'
import { useSettingsStore } from '@renderer/stores/settings'
import { clampBottomTerminalHeight, useBottomTerminalHeight } from '@renderer/stores/terminal-dock'
import { useViewStore } from '@renderer/stores/view'
import { terminalFontStack } from './font-stack'

export interface TerminalSize {
  cols: number
  rows: number
}

/** Shared xterm.js layout constants so pre-spawn estimation matches FitAddon. */
export const TERMINAL_LINE_HEIGHT = 1.32
export const TERMINAL_OVERVIEW_RULER_WIDTH = 8

// Fallback chrome sizes matching `.kp-tscreen` padding (`10px 8px 10px 14px`) and `--top-bar` (`52px`).
const SCREEN_PADDING_X = 22
const SCREEN_PADDING_Y = 20
const DEFAULT_HEADER_HEIGHT = 52
const SPLIT_HANDLE_WIDTH = 2

type LiveSizeProvider = (panel: string, split: boolean) => TerminalSize | null

let liveSizeProvider: LiveSizeProvider | null = null
let webglAvailable = true

/** Registers the xterm registry's live panel measurement once its module loads. */
export function setLiveTerminalSizeProvider(provider: LiveSizeProvider | null): void {
  liveSizeProvider = provider
}

/** Records whether the WebGL renderer is available so cell width rounding matches the active renderer. */
export function setWebglAvailable(available: boolean): void {
  webglAvailable = available
}

export function terminalFontFamily(): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return terminalFontStack(useSettingsStore.getState().settings.terminal.fontFamily, 'monospace')
  }
  const theme =
    getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace'
  return terminalFontStack(useSettingsStore.getState().settings.terminal.fontFamily, theme)
}

/** xterm.js measures its cells as a terminal opens, so the face must be loaded by then. */
export async function loadTerminalFont(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return
  const size = useSettingsStore.getState().settings.terminal.fontSize
  try {
    await document.fonts.load(`${size}px ${terminalFontFamily()}`)
  } catch (error) {
    console.warn('Terminal font unavailable; using a fallback', error)
  }
}

function clampGridSize(cols: number, rows: number): TerminalSize {
  return {
    cols: Math.max(2, Math.min(1000, Math.floor(cols))),
    rows: Math.max(1, Math.min(1000, Math.floor(rows))),
  }
}

function findPanelRoot(panel: string): HTMLElement | null {
  if (typeof document === 'undefined') return null
  for (const el of document.querySelectorAll<HTMLElement>('[data-bottom-terminal]')) {
    if (
      el.getAttribute('data-bottom-terminal') === panel &&
      el.clientWidth > 0 &&
      el.clientHeight > 0
    ) {
      return el
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-side-panel]')) {
    if (el.getAttribute('data-side-panel') === panel && el.clientWidth > 0 && el.clientHeight > 0) {
      return el
    }
  }
  return null
}

function screenPadding(root: HTMLElement): { x: number; y: number } {
  const screen = root.querySelector<HTMLElement>('.kp-tscreen')
  if (!screen || typeof getComputedStyle !== 'function') {
    return { x: SCREEN_PADDING_X, y: SCREEN_PADDING_Y }
  }
  const style = getComputedStyle(screen)
  const left = Number.parseFloat(style.paddingLeft)
  const right = Number.parseFloat(style.paddingRight)
  const top = Number.parseFloat(style.paddingTop)
  const bottom = Number.parseFloat(style.paddingBottom)
  return {
    x: Number.isFinite(left) && Number.isFinite(right) ? left + right : SCREEN_PADDING_X,
    y: Number.isFinite(top) && Number.isFinite(bottom) ? top + bottom : SCREEN_PADDING_Y,
  }
}

function measurePanelBox(panel: string, split: boolean): { width: number; height: number } | null {
  const root = findPanelRoot(panel)
  if (root) {
    if (!split) {
      const xterm = root.querySelector<HTMLElement>('.kp-tscreen__xterm')
      if (xterm && xterm.clientWidth > 0 && xterm.clientHeight > 0) {
        return { width: xterm.clientWidth, height: xterm.clientHeight }
      }
    }
    const pad = screenPadding(root)
    const body = root.querySelector<HTMLElement>('[data-terminal-panel] .kp-body')
    if (body && body.clientWidth > 0 && body.clientHeight > 0) {
      const boxWidth = split
        ? Math.floor((body.clientWidth - SPLIT_HANDLE_WIDTH) / 2) - pad.x
        : body.clientWidth - pad.x
      const boxHeight = body.clientHeight - pad.y
      if (boxWidth > 0 && boxHeight > 0) return { width: boxWidth, height: boxHeight }
    }
    const headerHeight =
      root.querySelector<HTMLElement>('.kp-head')?.offsetHeight ?? DEFAULT_HEADER_HEIGHT
    const rawWidth = split
      ? Math.floor((root.clientWidth - SPLIT_HANDLE_WIDTH) / 2) - pad.x
      : root.clientWidth - pad.x
    const rawHeight = root.clientHeight - headerHeight - pad.y
    if (rawWidth > 0 && rawHeight > 0) return { width: rawWidth, height: rawHeight }
  }

  // Fallback while the lazy bottom dock chunk is still mounting on cold launch.
  if (typeof document !== 'undefined' && useViewStore.getState().bottomTerminalOpen[panel]) {
    const mainCol = document.querySelector<HTMLElement>('.kp-main-col')
    if (mainCol && mainCol.clientWidth > 0 && mainCol.clientHeight > 0) {
      const dockHeight = clampBottomTerminalHeight(
        useBottomTerminalHeight.getState().height,
        mainCol.clientHeight,
      )
      const width = split
        ? Math.floor((mainCol.clientWidth - SPLIT_HANDLE_WIDTH) / 2) - SCREEN_PADDING_X
        : mainCol.clientWidth - SCREEN_PADDING_X
      const height = dockHeight - DEFAULT_HEADER_HEIGHT - SCREEN_PADDING_Y
      if (width > 0 && height > 0) return { width, height }
    }
  }
  return null
}

function measureCharMetrics(
  fontSize: number,
  family: string,
): { charWidth: number; charHeight: number } | null {
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null
  if (typeof OffscreenCanvas !== 'undefined') {
    ctx = new OffscreenCanvas(100, 100).getContext('2d')
  } else if (typeof document !== 'undefined') {
    ctx = document.createElement('canvas').getContext('2d')
  }
  if (!ctx) return null
  ctx.font = `${fontSize}px ${family}`
  const metrics = ctx.measureText('W')
  const charWidth = metrics.width
  const ascent = metrics.fontBoundingBoxAscent
  const descent = metrics.fontBoundingBoxDescent
  const rawHeight =
    Number.isFinite(ascent) && Number.isFinite(descent) && ascent + descent > 0
      ? ascent + descent
      : fontSize * 1.2
  if (
    !Number.isFinite(charWidth) ||
    charWidth <= 0 ||
    !Number.isFinite(rawHeight) ||
    rawHeight <= 0
  ) {
    return null
  }
  return { charWidth, charHeight: rawHeight }
}

function gridFromBox(width: number, height: number): TerminalSize | null {
  const fontSize = useSettingsStore.getState().settings.terminal.fontSize
  const family = terminalFontFamily()
  const metrics = measureCharMetrics(fontSize, family)
  if (!metrics) return null
  const dpr =
    typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  // Match xterm.js: WebglAddon floors device.char.width while the DOM renderer keeps it unfloored.
  const deviceCharWidth = webglAvailable
    ? Math.floor(metrics.charWidth * dpr)
    : metrics.charWidth * dpr
  const deviceCharHeight = Math.ceil(metrics.charHeight * dpr)
  const cssCellWidth = deviceCharWidth / dpr
  const cssCellHeight = Math.floor(deviceCharHeight * TERMINAL_LINE_HEIGHT) / dpr
  if (!(cssCellWidth > 0) || !(cssCellHeight > 0)) return null
  const availableWidth = Math.max(0, Math.trunc(width) - TERMINAL_OVERVIEW_RULER_WIDTH)
  const availableHeight = Math.max(0, Math.trunc(height))
  return clampGridSize(availableWidth / cssCellWidth, availableHeight / cssCellHeight)
}

function nextFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve()
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

/**
 * Estimates the terminal grid size for `panel` before spawning its PTY so shells such as zsh
 * receive matching initial dimensions and do not wrap `PROMPT_SP` against a narrower viewport.
 */
export async function estimatePanelTerminalSize(
  panel: string,
  options: { split?: boolean } = {},
): Promise<TerminalSize> {
  const split = options.split === true
  const live = liveSizeProvider?.(panel, split)
  if (live) return live
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return DEFAULT_TERMINAL_SIZE
  }
  await loadTerminalFont()
  const liveAfterFont = liveSizeProvider?.(panel, split)
  if (liveAfterFont) return liveAfterFont
  let box = measurePanelBox(panel, split)
  if (!box) {
    // Wait one frame when the panel was toggled open synchronously just before creating a terminal.
    await nextFrame()
    const liveAfterFrame = liveSizeProvider?.(panel, split)
    if (liveAfterFrame) return liveAfterFrame
    box = measurePanelBox(panel, split)
  }
  if (!box) return DEFAULT_TERMINAL_SIZE
  return gridFromBox(box.width, box.height) ?? DEFAULT_TERMINAL_SIZE
}
