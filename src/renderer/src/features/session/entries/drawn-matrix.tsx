// Generative dot-matrix canvases for image-generation placeholders:
// - Waiting tiles share one throttled 30fps loop that pauses when off-screen, hidden, blurred, or
//   under reduced motion (where a still organic constellation is shown).
// - Failed tiles draw once on mount, resize, or theme change with zero ongoing loop.

import { memo, useEffect, useRef } from 'react'
import { nextLoopFrame } from '@renderer/lib/beat'
import {
  isPageHidden,
  isWindowBlurred,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'

const GRID_STEP = 8
const FROZEN_TIME = 2.4
const FRAME_INTERVAL_MS = 32

function hash2(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0
  h = ((h ^ (h >> 13)) * 1274126177) | 0
  return ((h ^ (h >> 16)) >>> 0) / 4294967295
}

function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  if (root.dataset.theme === 'dark' || root.classList.contains('dark')) return true
  if (root.dataset.theme === 'light') return false
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
}

function isReducedMotion(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  if (root.dataset.reduceMotion === 'always' || root.hasAttribute('data-motion-none')) return true
  if (root.dataset.reduceMotion === 'never') return false
  return (
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function isAnimationPaused(): boolean {
  if (typeof document === 'undefined') return true
  const root = document.documentElement
  return (
    isPageHidden() ||
    isWindowBlurred() ||
    root.hasAttribute('data-page-hidden') ||
    root.hasAttribute('data-window-blurred')
  )
}

interface WaitPalette {
  stops: readonly [string, string, string, string, string]
  core: string
  dark: boolean
}

function readWaitPalette(canvas: HTMLCanvasElement): WaitPalette {
  const cs = getComputedStyle(canvas)
  const pick = (name: string) => cs.getPropertyValue(name).trim() || 'currentColor'
  return {
    stops: [
      pick('--ks-drawn-c0'),
      pick('--ks-drawn-c1'),
      pick('--ks-drawn-c2'),
      pick('--ks-drawn-c3'),
      pick('--ks-drawn-c4'),
    ],
    core: pick('--ks-drawn-core'),
    dark: isDarkTheme(),
  }
}

interface FailedPalette {
  stops: readonly [string, string, string]
  dark: boolean
}

function readFailedPalette(canvas: HTMLCanvasElement): FailedPalette {
  const cs = getComputedStyle(canvas)
  const pick = (name: string) => cs.getPropertyValue(name).trim() || 'currentColor'
  return {
    stops: [pick('--ks-drawn-f0'), pick('--ks-drawn-f1'), pick('--ks-drawn-f2')],
    dark: isDarkTheme(),
  }
}

function syncCanvasSize(canvas: HTMLCanvasElement): { w: number; h: number; dpr: number } | null {
  const rect = canvas.getBoundingClientRect()
  const w = Math.round(rect.width)
  const h = Math.round(rect.height)
  if (w <= 0 || h <= 0) return null
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const bw = Math.round(w * dpr)
  const bh = Math.round(h * dpr)
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw
    canvas.height = bh
  }
  return { w, h, dpr }
}

function drawWaitFrame(
  canvas: HTMLCanvasElement,
  index: number,
  palette: WaitPalette,
  tSec: number,
): void {
  const box = syncCanvasSize(canvas)
  if (!box) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const { w, h, dpr } = box
  const { stops, core, dark } = palette
  const seed = index * 97 + 13

  // Four irrational-period wandering attractors so energy clusters coalesce organically with no sweep axis.
  const t = tSec + index * 3.71
  const poles = [
    {
      x: 0.5 + 0.38 * Math.sin(t * 1.07 + 0.4) * Math.cos(t * 0.43 + 1.1),
      y: 0.5 + 0.38 * Math.cos(t * 0.87 + 2.1),
      r2: 0.14,
    },
    {
      x: 0.5 + 0.4 * Math.cos(t * 1.29 + 3.2),
      y: 0.5 + 0.36 * Math.sin(t * 0.97 + 0.9) * Math.cos(t * 0.51),
      r2: 0.13,
    },
    {
      x: 0.5 + 0.36 * Math.sin(t * 0.79 + 5.1),
      y: 0.5 + 0.38 * Math.sin(t * 1.37 + 4.3),
      r2: 0.11,
    },
    {
      x: 0.5 + 0.34 * Math.cos(t * 1.53 + 1.7),
      y: 0.5 + 0.34 * Math.cos(t * 1.13 + 0.5),
      r2: 0.09,
    },
  ]

  ctx.save()
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, w, h)

  const cols = Math.floor((w - 10) / GRID_STEP)
  const rows = Math.floor((h - 10) / GRID_STEP)
  if (cols <= 0 || rows <= 0) {
    ctx.restore()
    return
  }
  const ox = (w - (cols - 1) * GRID_STEP) * 0.5
  const oy = (h - (rows - 1) * GRID_STEP) * 0.5

  for (let gy = 0; gy < rows; gy++) {
    const py = oy + gy * GRID_STEP
    const ny = py / h
    const edgeY = Math.min(1, Math.min(ny, 1 - ny) * 9)
    for (let gx = 0; gx < cols; gx++) {
      const px = ox + gx * GRID_STEP
      const nx = px / w
      const edgeX = Math.min(1, Math.min(nx, 1 - nx) * 11)
      const edge = edgeX * edgeY

      const h1 = hash2(gx, gy, seed)
      const h2 = hash2(gx + 31, gy + 17, seed + 7)
      const h3 = hash2(gx + 59, gy + 43, seed + 19)

      const freq = 1.5 + h2 * 2.6
      const rawPulse = 0.5 + 0.5 * Math.sin(t * freq + h1 * Math.PI * 2)
      const sparkle = rawPulse * rawPulse

      let field = 0
      for (let p = 0; p < poles.length; p++) {
        const dx = nx - poles[p]!.x
        const dy = ny - poles[p]!.y
        field += Math.exp(-(dx * dx + dy * dy) / poles[p]!.r2)
      }
      field = Math.min(1.4, field * 0.82)

      const intensity = (0.09 + sparkle * 0.42 + field * (0.24 + sparkle * 0.72)) * edge
      if (intensity < 0.07) continue

      const colorPos = (h3 * 2.2 + field * 1.1 + 0.6 * Math.sin(t * 0.55 + h1 * 4.5)) % 5
      const stop = stops[Math.max(0, Math.min(4, Math.floor(colorPos)))]!
      const clamped = Math.min(1, intensity)
      const alpha = Math.min(dark ? 0.96 : 0.88, clamped * (dark ? 1.05 : 0.92))
      const radius = (dark ? 1.02 : 0.96) + clamped * (dark ? 1.18 : 0.98)

      ctx.fillStyle = stop
      if (clamped > 0.58) {
        ctx.globalAlpha = (clamped - 0.58) * (dark ? 0.5 : 0.24)
        ctx.beginPath()
        ctx.arc(px, py, radius * (dark ? 2.45 : 2.15), 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.globalAlpha = alpha
      ctx.beginPath()
      ctx.arc(px, py, radius, 0, Math.PI * 2)
      ctx.fill()

      if (dark && clamped > 0.8) {
        ctx.fillStyle = core
        ctx.globalAlpha = Math.min(0.88, (clamped - 0.8) * 3.2)
        ctx.beginPath()
        ctx.arc(px, py, radius * 0.45, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  }
  ctx.restore()
}

function drawFailedFrame(canvas: HTMLCanvasElement, index: number, palette: FailedPalette): void {
  const box = syncCanvasSize(canvas)
  if (!box) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const { w, h, dpr } = box
  const { stops, dark } = palette
  const seed = index * 131 + 41

  ctx.save()
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, w, h)

  const cols = Math.floor((w - 10) / GRID_STEP)
  const rows = Math.floor((h - 10) / GRID_STEP)
  if (cols <= 0 || rows <= 0) {
    ctx.restore()
    return
  }
  const ox = (w - (cols - 1) * GRID_STEP) * 0.5
  const oy = (h - (rows - 1) * GRID_STEP) * 0.5

  const clusters = [
    { x: 0.16, y: 0.8, r2: 0.14 },
    { x: 0.84, y: 0.22, r2: 0.13 },
    { x: 0.8, y: 0.82, r2: 0.09 },
  ]

  for (let gy = 0; gy < rows; gy++) {
    const py = oy + gy * GRID_STEP
    const ny = py / h
    const edgeY = Math.min(1, Math.min(ny, 1 - ny) * 9)
    for (let gx = 0; gx < cols; gx++) {
      const px = ox + gx * GRID_STEP
      const nx = px / w
      const edgeX = Math.min(1, Math.min(nx, 1 - nx) * 11)
      const edge = edgeX * edgeY

      // Elliptical quiet clearing behind the centered error icon and copy.
      const cx = (nx - 0.5) / 0.34
      const cy = (ny - 0.52) / 0.38
      const centerMask = Math.max(0, Math.min(1, (Math.sqrt(cx * cx + cy * cy) - 0.62) / 0.65))
      if (centerMask < 0.04) continue

      const h1 = hash2(gx, gy, seed)
      if (h1 < 0.4) continue

      const h2 = hash2(gx + 23, gy + 41, seed + 11)
      const h3 = hash2(gx + 71, gy + 19, seed + 29)

      let field = 0
      for (let p = 0; p < clusters.length; p++) {
        const dx = nx - clusters[p]!.x
        const dy = ny - clusters[p]!.y
        field += Math.exp(-(dx * dx + dy * dy) / clusters[p]!.r2)
      }
      const density = (0.1 + h2 * 0.36 + field * 0.44) * edge * centerMask
      if (density < 0.07) continue

      const cIdx = field > 0.35 ? (h3 > 0.45 ? 0 : 1) : h3 > 0.55 ? 2 : 1
      const clamped = Math.min(1, density)
      const alpha = Math.min(dark ? 0.68 : 0.56, clamped * (dark ? 0.78 : 0.64))
      const radius = 0.85 + clamped * 0.78

      ctx.fillStyle = stops[cIdx]!
      if (clamped > 0.62 && cIdx < 2) {
        ctx.globalAlpha = (clamped - 0.62) * (dark ? 0.34 : 0.2)
        ctx.beginPath()
        ctx.arc(px, py, radius * 2.1, 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.globalAlpha = alpha
      ctx.beginPath()
      ctx.arc(px, py, radius, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  ctx.restore()
}

// ── Shared single loop for all active waiting tiles ────────────────────────

interface ActiveTile {
  canvas: HTMLCanvasElement
  index: number
  visible: boolean
  palette: WaitPalette
}

const activeTiles = new Map<HTMLCanvasElement, ActiveTile>()
let io: IntersectionObserver | null = null
let cancelLoop: (() => void) | null = null
let lastDraw = 0
let unsubGlobal: (() => void) | null = null

function refreshPalettesAndSchedule(): void {
  for (const tile of activeTiles.values()) {
    tile.palette = readWaitPalette(tile.canvas)
  }
  if (isReducedMotion()) {
    stopLoop()
    for (const tile of activeTiles.values()) {
      if (tile.visible) drawWaitFrame(tile.canvas, tile.index, tile.palette, FROZEN_TIME)
    }
    return
  }
  scheduleLoop()
}

function stopLoop(): void {
  if (!cancelLoop) return
  cancelLoop()
  cancelLoop = null
}

function hasVisibleTile(): boolean {
  for (const tile of activeTiles.values()) {
    if (tile.visible) return true
  }
  return false
}

function tickWait(now: number): void {
  cancelLoop = null
  if (!hasVisibleTile() || isAnimationPaused() || isReducedMotion()) return
  if (now - lastDraw >= FRAME_INTERVAL_MS) {
    lastDraw = now
    const tSec = now / 1000
    for (const tile of activeTiles.values()) {
      if (tile.visible && tile.canvas.isConnected) {
        drawWaitFrame(tile.canvas, tile.index, tile.palette, tSec)
      }
    }
  }
  cancelLoop = nextLoopFrame(tickWait)
}

function scheduleLoop(): void {
  if (cancelLoop) return
  if (!hasVisibleTile() || isAnimationPaused() || isReducedMotion()) return
  cancelLoop = nextLoopFrame(tickWait)
}

function ensureGlobalListeners(): void {
  if (unsubGlobal || typeof document === 'undefined') return
  const onChange = () => {
    if (isAnimationPaused()) {
      stopLoop()
      return
    }
    refreshPalettesAndSchedule()
  }
  const unsubVis = subscribePageVisibility(onChange)
  const unsubBlur = subscribeWindowBlurred(onChange)
  const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(onChange) : null
  mo?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [
      'data-theme',
      'class',
      'data-reduce-motion',
      'data-motion-none',
      'data-page-hidden',
      'data-window-blurred',
    ],
  })
  const darkMq =
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null
  const redMq =
    typeof window !== 'undefined' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  darkMq?.addEventListener('change', onChange)
  redMq?.addEventListener('change', onChange)
  unsubGlobal = () => {
    unsubVis()
    unsubBlur()
    mo?.disconnect()
    darkMq?.removeEventListener('change', onChange)
    redMq?.removeEventListener('change', onChange)
    unsubGlobal = null
  }
}

function ensureObserver(): IntersectionObserver | null {
  if (io || typeof IntersectionObserver === 'undefined') return io
  io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const tile = activeTiles.get(entry.target as HTMLCanvasElement)
      if (!tile) continue
      tile.visible = entry.isIntersecting
      if (tile.visible) {
        drawWaitFrame(
          tile.canvas,
          tile.index,
          tile.palette,
          isReducedMotion() ? FROZEN_TIME : performance.now() / 1000,
        )
      }
    }
    if (hasVisibleTile()) scheduleLoop()
    else stopLoop()
  })
  return io
}

export const DrawnWaitCanvas = memo(function DrawnWaitCanvas({ index }: { index: number }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    ensureGlobalListeners()
    const observer = ensureObserver()
    const tile: ActiveTile = {
      canvas,
      index,
      visible: observer === null,
      palette: readWaitPalette(canvas),
    }
    activeTiles.set(canvas, tile)
    observer?.observe(canvas)
    drawWaitFrame(
      canvas,
      index,
      tile.palette,
      isReducedMotion() ? FROZEN_TIME : performance.now() / 1000,
    )
    if (tile.visible) scheduleLoop()

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (!tile.visible) return
            drawWaitFrame(
              canvas,
              tile.index,
              tile.palette,
              isReducedMotion() ? FROZEN_TIME : performance.now() / 1000,
            )
          })
        : null
    ro?.observe(canvas)

    return () => {
      ro?.disconnect()
      observer?.unobserve(canvas)
      activeTiles.delete(canvas)
      if (activeTiles.size === 0) {
        stopLoop()
        io?.disconnect()
        io = null
        unsubGlobal?.()
      }
    }
  }, [index])

  return <canvas ref={ref} className="ks-drawn__matrix" aria-hidden />
})

export const DrawnFailedCanvas = memo(function DrawnFailedCanvas({ index }: { index: number }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const paint = () => drawFailedFrame(canvas, index, readFailedPalette(canvas))
    paint()

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(paint) : null
    ro?.observe(canvas)

    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(paint) : null
    mo?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    })
    const darkMq =
      typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    darkMq?.addEventListener('change', paint)

    return () => {
      ro?.disconnect()
      mo?.disconnect()
      darkMq?.removeEventListener('change', paint)
    }
  }, [index])

  return <canvas ref={ref} className="ks-drawn__matrix-fail" aria-hidden />
})
