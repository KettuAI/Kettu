import { useLayoutEffect, useRef, type RefObject } from 'react'
import { BEAT_MS, clearBeat, holdBeat, setBeatInterval } from '@renderer/lib/beat'
import { subscribePageVisibility, subscribeWindowBlurred } from '@renderer/lib/page-visibility'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  CELLS,
  DOT_FRAME_INTERVAL_MS,
  dotPatternDurationMs,
  sampleDotOpacities,
  type DotPattern,
} from './turn-dot-patterns'

/** 单个九点动画实例的模式与倍速描述。 */
export interface DotLoopSpec {
  pattern: DotPattern
  slower: number
}

/** 调度器内部追踪的单个九点动画实例。 */
export interface DotLoopEntry {
  readonly pattern: DotPattern
  readonly slower: number
  paused: boolean
  visible: boolean
  elapsedMs: number
  lastTickAt: number | null
  lastOpacities: (number | null)[]
  applyCellOpacity(index: number, opacity: number): void
  resetCells(): void
}

/** Status glint cycle aligned to 27 dot beats (1620 ms at 60 ms per beat). */
export const STATUS_GLINT_DURATION_MS = DOT_FRAME_INTERVAL_MS * 27

/** Cyclic indicator stepped on the shared dot-loop beat. */
export interface BeatLoopEntry {
  readonly durationMs: number
  paused: boolean
  visible: boolean
  elapsedMs: number
  lastTickAt: number | null
  onBeat(progress: number): void
  reset(): void
}

export type SchedulerEntry = DotLoopEntry | BeatLoopEntry

function isBeatLoopEntry(entry: SchedulerEntry): entry is BeatLoopEntry {
  return 'onBeat' in entry
}

function entryDurationMs(entry: SchedulerEntry): number {
  if (isBeatLoopEntry(entry)) {
    return Number.isFinite(entry.durationMs) && entry.durationMs > 0
      ? entry.durationMs
      : DOT_FRAME_INTERVAL_MS
  }
  return dotPatternDurationMs(entry.pattern, entry.slower)
}

export interface DotLoopSchedulerDeps {
  /** Whether an entry must hold still now: all do on page hide and reduced motion, beats on blur too. */
  isHeld: (entry: SchedulerEntry) => boolean
  /** 单调时钟来源，默认使用 performance.now。 */
  now?: () => number
}

/**
 * 九点状态动画的共享限帧调度器：
 * 全页面所有可见且活跃的 `TurnDots` / `BackgroundDots` 共用同一个低频节拍定时器，
 * 在同一帧内批量更新已变化的圆点透明度，避免高刷屏（100Hz/120Hz）下连续动画或相位错开导致的满帧合成。
 * 当窗口隐藏、开启减弱动效或全部实例滚出视口时立刻停表；窗口可见但失焦时仅九点运行标记继续，扫光暂停。
 */
export class DotLoopScheduler {
  private readonly entries = new Set<SchedulerEntry>()
  private readonly isHeld: (entry: SchedulerEntry) => boolean
  private readonly now: () => number
  private timer: number | null = null
  private period = 0
  private releaseBeat: (() => void) | null = null

  constructor(deps: DotLoopSchedulerDeps) {
    this.isHeld = deps.isHeld
    this.now = deps.now ?? (() => performance.now())
  }

  /** 当前是否正在驱动全局限帧定时器（供测试与诊断验证按需启停）。 */
  isRunning(): boolean {
    return this.timer !== null
  }

  /** 当前注册的动画实例数。 */
  size(): number {
    return this.entries.size
  }

  /** 注册实例并立即绘制其初始帧，按需启动全局定时器。 */
  add(entry: SchedulerEntry): void {
    this.entries.add(entry)
    this.paint(entry)
    if (!this.isHeld(entry) && !entry.paused && entry.visible) {
      entry.lastTickAt = this.now()
    } else {
      entry.lastTickAt = null
    }
    this.syncTimer()
  }

  /** 注销实例并还原其圆点样式；若已无活跃实例则立刻停表。 */
  remove(entry: SchedulerEntry): void {
    if (!this.entries.delete(entry)) return
    entry.lastTickAt = null
    if (isBeatLoopEntry(entry)) entry.reset()
    else entry.resetCells()
    this.syncTimer()
  }

  /** Updates manual pause state, preserving phase and ensuring the shared timer stays synced. */
  setPaused(entry: SchedulerEntry, paused: boolean): void {
    if (entry.paused === paused) {
      if (!paused && entry.visible && !this.isHeld(entry)) {
        if (entry.lastTickAt === null) entry.lastTickAt = this.now()
        this.syncTimer()
      }
      return
    }
    this.freezeElapsed(entry)
    entry.paused = paused
    if (!paused && entry.visible && !this.isHeld(entry)) {
      entry.lastTickAt = this.now()
    }
    this.syncTimer()
  }

  /** Updates viewport visibility (driven by IntersectionObserver) and resumes timer when visible. */
  setVisible(entry: SchedulerEntry, visible: boolean): void {
    if (entry.visible === visible) {
      if (visible && !entry.paused && !this.isHeld(entry)) {
        if (entry.lastTickAt === null) entry.lastTickAt = this.now()
        this.syncTimer()
      }
      return
    }
    this.freezeElapsed(entry)
    entry.visible = visible
    if (visible && !entry.paused && !this.isHeld(entry)) {
      entry.lastTickAt = this.now()
    }
    this.syncTimer()
  }

  /** 响应窗口聚焦/失焦、页面显隐或减弱动效变更，统一切换停表或续播。 */
  refreshHeld(): void {
    const currentNow = this.now()
    for (const entry of this.entries) {
      if (this.isHeld(entry) || entry.paused || !entry.visible) {
        this.freezeElapsed(entry, currentNow)
      } else if (entry.lastTickAt === null) {
        entry.lastTickAt = currentNow
      }
    }
    this.syncTimer()
  }

  /** 单次共享节拍：所有活跃且可见实例对齐到同一时刻推进相位并仅写入发生变化的圆点。 */
  tick(): void {
    const currentNow = this.now()
    let activeCount = 0
    for (const entry of this.entries) {
      if (entry.paused || !entry.visible || this.isHeld(entry)) {
        this.freezeElapsed(entry, currentNow)
        continue
      }
      activeCount += 1
      const durationMs = entryDurationMs(entry)
      const delta = entry.lastTickAt === null ? 0 : Math.max(0, currentNow - entry.lastTickAt)
      entry.elapsedMs = (entry.elapsedMs + delta) % durationMs
      entry.lastTickAt = currentNow
      this.paint(entry)
    }
    if (activeCount === 0) this.stopTimer()
  }

  private freezeElapsed(entry: SchedulerEntry, currentNow = this.now()): void {
    if (entry.lastTickAt !== null) {
      const durationMs = entryDurationMs(entry)
      const delta = Math.max(0, currentNow - entry.lastTickAt)
      entry.elapsedMs = (entry.elapsedMs + delta) % durationMs
      entry.lastTickAt = null
    }
  }

  private paint(entry: SchedulerEntry): void {
    if (isBeatLoopEntry(entry)) {
      const durationMs = entryDurationMs(entry)
      entry.onBeat((((entry.elapsedMs / durationMs) % 1) + 1) % 1)
      return
    }
    const opacities = sampleDotOpacities(entry.pattern, entry.elapsedMs, entry.slower)
    for (let i = 0; i < opacities.length; i++) {
      const next = opacities[i]
      if (next === null || next === undefined) continue
      if (entry.lastOpacities[i] === next) continue
      entry.lastOpacities[i] = next
      entry.applyCellOpacity(i, next)
    }
  }

  /** How often to draw: not at all, on every beat, or on every second one with only `chase` marks. */
  private wantedPeriod(): number {
    let period = 0
    for (const entry of this.entries) {
      if (entry.paused || !entry.visible || this.isHeld(entry)) continue
      // A chase moves on by one dot in 120 ms, so half the frames still show each of its steps.
      if (isBeatLoopEntry(entry) || entry.pattern !== 'chase') return BEAT_MS
      period = BEAT_MS * 2
    }
    return period
  }

  private syncTimer(): void {
    const period = this.wantedPeriod()
    if (period === 0) return this.stopTimer()
    if (this.period === period) return
    clearBeat(this.timer)
    this.period = period
    this.timer = setBeatInterval(() => this.tick(), period)
    this.releaseBeat ??= holdBeat()
  }

  private stopTimer(): void {
    clearBeat(this.timer)
    this.timer = null
    this.period = 0
    this.releaseBeat?.()
    this.releaseBeat = null
  }
}

function held(entry: SchedulerEntry): boolean {
  if (typeof document === 'undefined') return true
  const root = document.documentElement
  return (
    root.hasAttribute('data-page-hidden') ||
    // The dots say a task is running, so they go on in a visible window without the focus.
    (isBeatLoopEntry(entry) && root.hasAttribute('data-window-blurred')) ||
    prefersReducedMotion()
  )
}

const sharedScheduler = new DotLoopScheduler({ isHeld: held })
const observedEntries = new WeakMap<Element, SchedulerEntry>()
const observedContainers = new Set<Element>()
let visibilityObserver: IntersectionObserver | null = null
let following = false

function getVisibilityObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver !== 'function') return null
  visibilityObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const targetEntry = observedEntries.get(entry.target)
        if (!targetEntry) continue
        sharedScheduler.setVisible(targetEntry, entry.isIntersecting || entry.intersectionRatio > 0)
      }
    },
    { rootMargin: '64px 0px' },
  )
  return visibilityObserver
}

function reobserveContainer(container: Element): void {
  const observer = visibilityObserver
  if (!observer || !container.isConnected) return
  observer.unobserve(container)
  observer.observe(container)
}

/**
 * Re-probes currently non-visible running containers so IntersectionObserver immediately delivers
 * fresh visibility after focus restoration, page show, or pane/tab switches.
 */
function reobserveHiddenEntries(): void {
  if (observedContainers.size === 0 || !visibilityObserver) return
  for (const container of observedContainers) {
    const entry = observedEntries.get(container)
    if (!entry || entry.paused || entry.visible || held(entry)) continue
    reobserveContainer(container)
  }
}

function wake(): void {
  sharedScheduler.refreshHeld()
  reobserveHiddenEntries()
}

function follow(): void {
  if (following || typeof document === 'undefined') return
  following = true
  new MutationObserver(wake).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-page-hidden', 'data-window-blurred', 'data-reduce-motion'],
  })
  subscribePageVisibility(wake)
  subscribeWindowBlurred(wake)
  if (typeof window !== 'undefined') {
    if (typeof window.matchMedia === 'function') {
      window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', wake)
    }
    window.addEventListener('focus', wake)
    window.addEventListener('pageshow', wake)
  }
  onThemeStyleChange(wake)
}

type DotCell = Element & ElementCSSInlineStyle

/**
 * Shows a dot at `opacity`, or as its style sheet does. Only the alpha of its color changes, which
 * repaints the dot alone: a new `opacity` has the browser rebuild the layers of the whole page. So
 * can a color that turns fully opaque, since the dot's layer then hides what is below it.
 */
function paintDot(cell: DotCell, opacity: number | null): void {
  const alpha = opacity === null ? '' : `${(Math.min(opacity, 0.999) * 100).toFixed(1)}%`
  if (cell instanceof SVGElement) {
    cell.style.fillOpacity = alpha
    return
  }
  cell.style.backgroundColor = alpha && `color-mix(in srgb, currentColor ${alpha}, transparent)`
}

/**
 * Drives the frame-paced opacity loop for a 3x3 dot grid; when `spec` is null all dots stay still.
 * Pauses on `paused`, page hide, reduced motion, or while scrolled out of view.
 */
export function useDotLoops(
  cells: RefObject<(DotCell | null)[]>,
  spec: DotLoopSpec | null,
  paused = false,
): void {
  const entryRef = useRef<DotLoopEntry | null>(null)
  const containerRef = useRef<Element | null>(null)
  const pattern = spec?.pattern ?? null
  const slower = spec?.slower ?? 1

  useLayoutEffect(() => {
    if (!pattern) return
    const snapshot = cells.current.slice(0, CELLS.length)
    if (!snapshot.some(Boolean)) return
    let container: Element | null = null
    for (const cell of snapshot) {
      if (cell?.parentElement) {
        container = cell.parentElement
        break
      }
    }
    follow()
    // Start paused to paint frame 0; the synchronous effect below applies `paused` before paint.
    const current: DotLoopEntry = {
      pattern,
      slower,
      paused: true,
      visible: true,
      elapsedMs: 0,
      lastTickAt: null,
      lastOpacities: Array.from({ length: CELLS.length }, () => null),
      applyCellOpacity: (index, opacity) => {
        const cell = snapshot[index]
        if (cell) paintDot(cell, opacity)
      },
      resetCells: () => {
        for (const cell of snapshot) {
          if (cell) paintDot(cell, null)
        }
      },
    }
    entryRef.current = current
    containerRef.current = container
    sharedScheduler.add(current)
    const observer = container ? getVisibilityObserver() : null
    if (observer && container) {
      observedEntries.set(container, current)
      observedContainers.add(container)
      observer.observe(container)
    }
    return () => {
      if (observer && container) {
        observer.unobserve(container)
        if (observedEntries.get(container) === current) {
          observedEntries.delete(container)
          observedContainers.delete(container)
        }
      }
      sharedScheduler.remove(current)
      if (entryRef.current === current) entryRef.current = null
      if (containerRef.current === container) containerRef.current = null
    }
  }, [cells, pattern, slower])

  useLayoutEffect(() => {
    const current = entryRef.current
    if (!current) return
    sharedScheduler.setPaused(current, paused)
    if (!paused && !current.visible && containerRef.current) {
      reobserveContainer(containerRef.current)
    }
  }, [pattern, slower, paused])
}

/**
 * Steps a status glint's `--ks-glint-progress` CSS property on the shared dot-loop beat.
 * Shares hold (page hide, window blur, reduced motion) and offscreen visibility pausing with dots.
 */
export function useStatusGlint(
  target: RefObject<(Element & ElementCSSInlineStyle) | null>,
  paused = false,
): void {
  const entryRef = useRef<BeatLoopEntry | null>(null)
  const containerRef = useRef<Element | null>(null)

  useLayoutEffect(() => {
    const el = target.current
    if (!el) return
    // The label the glint lies on tells whether it is in view.
    const container = el.parentElement ?? el
    follow()
    let lastValue: string | null = null
    // Start paused to paint frame 0; the synchronous effect below applies `paused` before paint.
    const current: BeatLoopEntry = {
      durationMs: STATUS_GLINT_DURATION_MS,
      paused: true,
      visible: true,
      elapsedMs: 0,
      lastTickAt: null,
      onBeat: (progress) => {
        const value = String(Math.round(progress * 10000) / 10000)
        if (value === lastValue) return
        lastValue = value
        el.style.setProperty('--ks-glint-progress', value)
      },
      reset: () => {
        el.style.removeProperty('--ks-glint-progress')
      },
    }
    entryRef.current = current
    containerRef.current = container
    sharedScheduler.add(current)
    const observer = getVisibilityObserver()
    if (observer) {
      observedEntries.set(container, current)
      observedContainers.add(container)
      observer.observe(container)
    }
    return () => {
      if (observer) {
        observer.unobserve(container)
        if (observedEntries.get(container) === current) {
          observedEntries.delete(container)
          observedContainers.delete(container)
        }
      }
      sharedScheduler.remove(current)
      if (entryRef.current === current) entryRef.current = null
      if (containerRef.current === container) containerRef.current = null
    }
  }, [target])

  useLayoutEffect(() => {
    const current = entryRef.current
    if (!current) return
    sharedScheduler.setPaused(current, paused)
    if (!paused && !current.visible && containerRef.current) {
      reobserveContainer(containerRef.current)
    }
  }, [paused])
}
