import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefObject,
} from 'react'
import {
  ArrowLeft01Icon,
  BulbIcon,
  Settings02Icon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  computeThumbGeometryAt,
  hitTestSegments,
  normalizeSegmentBounds,
  type SegmentBound,
} from '@shared/effort-geometry'
import { EFFORT_STYLES, normalizeEffortStyle, type EffortStyle } from '@shared/settings'
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import type { ActiveComponent, ThemedAction } from '@renderer/features/theme-components/active'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import {
  isPageHidden,
  isWindowBlurred,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { effortVisualRank, type EffortItem, type EffortRank } from './effort-rank'

export type { EffortItem, EffortRank }

export interface EffortAppearanceMenuProps {
  onStyleChange: (style: EffortStyle) => void
  effortGlow: boolean
  onGlowChange: (on: boolean) => void
  /** Absent where the interface's language has no names of its own for the levels. */
  translated?: { on: boolean; onChange: (on: boolean) => void }
  onOpenSettings: () => void
}

export interface EffortControlProps {
  levels: readonly EffortItem[]
  value: string
  onChange: (id: string) => void
  label: string
  style: EffortStyle
  unavailable?: string
  unavailableHint?: string
  disabled?: boolean
  defaultExpanded?: boolean
  appearanceMenu?: EffortAppearanceMenuProps
}

function isMotionPaused(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  return (
    isPageHidden() ||
    isWindowBlurred() ||
    root.hasAttribute('data-page-hidden') ||
    root.hasAttribute('data-window-blurred')
  )
}

function isCoarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  )
}

/** Ambient depth glow rendered inside ModelPicker's floor glow slot when enabled in Appearance settings. */
export function EffortAmbientGlow({ rank }: { rank: EffortRank }) {
  return (
    <div className="k-ef-glow" data-rank={rank} aria-hidden="true">
      <div className="k-ef-glow__orb" />
    </div>
  )
}

interface ScrubSample {
  rel: number
  floatPos: number
  snapIdx: number
}

function sampleTrack(el: HTMLElement, count: number, clientX: number): ScrubSample {
  const rect = el.getBoundingClientRect()
  const n = Math.max(1, count)
  const rel = Math.max(0, Math.min(0.9999, (clientX - rect.left) / Math.max(1, rect.width)))
  const floatPos = Math.max(0, Math.min(n - 1, rel * n - 0.5))
  const snapIdx = Math.max(0, Math.min(n - 1, Math.floor(rel * n)))
  return { rel, floatPos, snapIdx }
}

function useHorizontalScrub({
  trackRef,
  count,
  enabled,
  measureSegments,
  onMove,
  onCommit,
  onHover,
}: {
  trackRef: RefObject<HTMLElement | null>
  count: number
  enabled: boolean
  measureSegments?: () => readonly SegmentBound[]
  onMove: (sample: ScrubSample) => void
  onCommit: (sample: ScrubSample) => void
  onHover?: (sample: ScrubSample | null) => void
}) {
  const dragState = useRef<{
    pointerId: number | null
    startX: number
    active: boolean
  }>({ pointerId: null, startX: 0, active: false })

  const sampleAt = useCallback(
    (el: HTMLElement, clientX: number): ScrubSample => {
      if (measureSegments) {
        const segments = measureSegments()
        if (segments.length === count && segments.length > 0) {
          return hitTestSegments(segments, clientX)
        }
      }
      return sampleTrack(el, count, clientX)
    },
    [measureSegments, count],
  )

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!enabled || e.button !== 0 || count <= 1) return
      dragState.current = { pointerId: e.pointerId, startX: e.clientX, active: false }
    },
    [enabled, count],
  )

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const el = trackRef.current
      if (!el || count <= 0) return
      const sample = sampleAt(el, e.clientX)
      onHover?.(sample)
      const st = dragState.current
      if (!enabled || st.pointerId !== e.pointerId) return
      if (!st.active) {
        if (Math.abs(e.clientX - st.startX) < 3) return
        st.active = true
        el.dataset.dragging = 'true'
        try {
          el.setPointerCapture(e.pointerId)
        } catch {
          // Synthetic pointer events may lack pointer capture support.
        }
      }
      onMove(sample)
    },
    [trackRef, count, enabled, sampleAt, onHover, onMove],
  )

  const finishDrag = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const el = trackRef.current
      const st = dragState.current
      if (st.pointerId !== e.pointerId) return
      const wasActive = st.active
      dragState.current = { pointerId: null, startX: 0, active: false }
      if (!el || !wasActive) return
      delete el.dataset.dragging
      try {
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
      } catch {
        // Ignore capture release errors on detached targets.
      }
      const sample = sampleAt(el, e.clientX)
      onCommit(sample)
      // A touch drag never focused a level, and focusing one would hold the morph capsule open.
      if (e.pointerType !== 'touch' || el.contains(document.activeElement)) {
        el.querySelector<HTMLButtonElement>(`[data-ef-idx="${sample.snapIdx}"]`)?.focus()
      }
    },
    [trackRef, sampleAt, onCommit],
  )

  const onPointerLeave = useCallback(() => {
    if (!dragState.current.active) onHover?.(null)
  }, [onHover])

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: finishDrag,
    onPointerCancel: finishDrag,
    onPointerLeave,
  }
}

/** What a level shown by its short name is called in full. */
const fullName = (lv: EffortItem): { title?: string; 'aria-label'?: string } =>
  lv.short ? { title: lv.label, 'aria-label': lv.label } : {}

export function EffortControl({
  levels,
  value,
  onChange,
  label,
  style,
  unavailable,
  unavailableHint,
  disabled = false,
  defaultExpanded = false,
  appearanceMenu,
}: EffortControlProps) {
  const { t: tSettings } = useTranslation('settings')
  const { t: tComposer } = useTranslation('composer')
  const labelId = useId()
  const groupRef = useRef<HTMLDivElement>(null)

  const count = levels.length
  const foundIdx = levels.findIndex((it) => it.id === value)
  const activeIdx = foundIdx >= 0 ? foundIdx : Math.max(0, count - 1)
  const rank = effortVisualRank(activeIdx, levels)

  const chooseIndex = useCallback(
    (idx: number) => {
      if (disabled || count === 0) return
      const clamped = ((idx % count) + count) % count
      const item = levels[clamped]
      if (item && item.id !== value) onChange(item.id)
    },
    [disabled, count, levels, value, onChange],
  )

  const onRadioKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (disabled || count <= 1) return
      let nextIdx: number | null = null
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        nextIdx = (activeIdx + 1) % count
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        nextIdx = (activeIdx - 1 + count) % count
      } else if (e.key === 'Home') {
        nextIdx = 0
      } else if (e.key === 'End') {
        nextIdx = count - 1
      }
      if (nextIdx === null) return
      e.preventDefault()
      const next = levels[nextIdx]
      if (!next) return
      if (next.id !== value) onChange(next.id)
      const btns = groupRef.current?.querySelectorAll<HTMLButtonElement>('[data-ef-idx]')
      btns?.[nextIdx]?.focus()
    },
    [disabled, count, activeIdx, levels, value, onChange],
  )

  const themed = useThemeComponent('composer.effort')
  const drawn = themed && appearanceMenu ? null : style

  if (count === 0 && !unavailable) return null

  const body =
    count === 0 ? (
      <div className="k-ef-unavail">
        <span className="k-ef-unavail__left">
          <span className="k-ef-unavail__icon">
            <Glyph icon={SquareLock02Icon} />
          </span>
          <span className="k-ef-unavail__label">{label}</span>
        </span>
        <span className="k-ef-unavail__note" title={unavailableHint ?? unavailable}>
          {unavailable}
        </span>
      </div>
    ) : (
      <div className="k-ef-wrap" data-disabled={disabled ? '' : undefined}>
        {themed && drawn === null && (
          <ThemedEffort
            of={themed}
            levels={levels}
            activeIdx={activeIdx}
            label={label}
            labelId={labelId}
            disabled={disabled}
            groupRef={groupRef}
            onChoose={chooseIndex}
            onRadioKeyDown={onRadioKeyDown}
          />
        )}
        {drawn === 'morph' && (
          <MorphEffort
            levels={levels}
            activeIdx={activeIdx}
            label={label}
            labelId={labelId}
            disabled={disabled}
            defaultExpanded={defaultExpanded}
            groupRef={groupRef}
            onChoose={chooseIndex}
            onRadioKeyDown={onRadioKeyDown}
          />
        )}

        {drawn === 'vernier' && (
          <VernierEffort
            levels={levels}
            activeIdx={activeIdx}
            label={label}
            labelId={labelId}
            disabled={disabled}
            groupRef={groupRef}
            onChoose={chooseIndex}
            onRadioKeyDown={onRadioKeyDown}
          />
        )}

        {drawn === 'spectrum' && (
          <SpectrumEffort
            levels={levels}
            activeIdx={activeIdx}
            rank={rank}
            label={label}
            labelId={labelId}
            disabled={disabled}
            groupRef={groupRef}
            onChoose={chooseIndex}
            onRadioKeyDown={onRadioKeyDown}
          />
        )}

        {drawn === 'harmonic' && (
          <HarmonicEffort
            levels={levels}
            activeIdx={activeIdx}
            rank={rank}
            label={label}
            labelId={labelId}
            disabled={disabled}
            groupRef={groupRef}
            onChoose={chooseIndex}
            onRadioKeyDown={onRadioKeyDown}
          />
        )}

        {drawn === 'classic' && (
          <ClassicEffort
            levels={levels}
            activeIdx={activeIdx}
            label={label}
            labelId={labelId}
            disabled={disabled}
            groupRef={groupRef}
            onChoose={chooseIndex}
            onRadioKeyDown={onRadioKeyDown}
          />
        )}
      </div>
    )

  if (!appearanceMenu) return body

  return (
    <ContextMenu>
      <ContextMenuTrigger render={body} />
      <ContextMenuContent data-kettu-keep-picker-open="">
        <ContextMenuGroup>
          <ContextMenuLabel>{tSettings('appearance.effortStyle.name')}</ContextMenuLabel>
          <ContextMenuRadioGroup
            value={style}
            onValueChange={(next) => {
              const picked = normalizeEffortStyle(next)
              if (picked && picked !== style) appearanceMenu.onStyleChange(picked)
            }}
          >
            {EFFORT_STYLES.map((id) => (
              <ContextMenuRadioItem key={id} value={id}>
                {tSettings(`appearance.effortStyle.options.${id}`)}
              </ContextMenuRadioItem>
            ))}
          </ContextMenuRadioGroup>
        </ContextMenuGroup>
        <ContextMenuSeparator />
        <ContextMenuCheckboxItem
          checked={appearanceMenu.effortGlow}
          onCheckedChange={appearanceMenu.onGlowChange}
        >
          {tSettings('appearance.effortGlow.name')}
        </ContextMenuCheckboxItem>
        {appearanceMenu.translated && (
          <ContextMenuCheckboxItem
            checked={appearanceMenu.translated.on}
            onCheckedChange={appearanceMenu.translated.onChange}
          >
            {tSettings('appearance.effortTranslated.name')}
          </ContextMenuCheckboxItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={appearanceMenu.onOpenSettings}>
          <MenuGlyph icon={Settings02Icon} />
          {tComposer('controls.customizeEffortAppearance')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

interface VariantSharedProps {
  levels: readonly EffortItem[]
  activeIdx: number
  label: string
  labelId: string
  disabled: boolean
  groupRef: RefObject<HTMLDivElement | null>
  onChoose: (idx: number) => void
  onRadioKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void
}

/** The levels as the theme draws them, chosen, dragged across and stepped through as Kettu's are. */
function ThemedEffort({
  of,
  levels,
  activeIdx,
  label,
  labelId,
  disabled,
  groupRef,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps & { of: ActiveComponent<'composer.effort'> }) {
  const count = levels.length
  const measureSegments = useCallback(
    (): SegmentBound[] =>
      Array.from(groupRef.current?.querySelectorAll('[data-ef-idx]') ?? [], (level) => {
        const { left, width } = level.getBoundingClientRect()
        return { left, width }
      }),
    [groupRef],
  )
  const scrub = useHorizontalScrub({
    trackRef: groupRef,
    count,
    enabled: !disabled,
    measureSegments,
    onMove: (sample) => onChoose(sample.snapIdx),
    onCommit: (sample) => onChoose(sample.snapIdx),
  })
  const step = (by: 1 | -1): ThemedAction => {
    const next = levels[activeIdx + by]
    return press({
      label: next?.label ?? label,
      disabled: disabled || !next,
      onPress: () => onChoose(activeIdx + by),
    })
  }
  return (
    <Themed
      of={of}
      data={{
        label,
        level: levels[activeIdx]?.label ?? '',
        index: activeIdx,
        count,
        levels: levels.map((level, i) => ({
          id: level.id,
          name: level.label,
          chosen: i === activeIdx,
          passed: i <= activeIdx,
        })),
        disabled,
      }}
      actions={{ up: step(1), down: step(-1) }}
      actionOf={(id) => {
        const i = levels.findIndex((level) => level.id === id)
        if (i < 0) return null
        return press({
          label: levels[i]!.label,
          disabled,
          onPress: () => onChoose(i),
          more: {
            role: 'radio',
            'aria-checked': i === activeIdx,
            tabIndex: i === activeIdx ? 0 : -1,
            'data-ef-idx': i,
          },
        })
      }}
      root={{
        ref: groupRef as Ref<HTMLElement>,
        role: 'radiogroup',
        'aria-label': label,
        onKeyDown: onRadioKeyDown,
        ...scrub,
      }}
      fallback={
        <ClassicEffort
          levels={levels}
          activeIdx={activeIdx}
          label={label}
          labelId={labelId}
          disabled={disabled}
          groupRef={groupRef}
          onChoose={onChoose}
          onRadioKeyDown={onRadioKeyDown}
        />
      }
    />
  )
}

const MAX_COMPACT_WIDTH_CACHE = 64
const compactWidthCache = new Map<string, number>()
let effortThemeVersion = 0
let effortInvalidationAttached = false

function ensureEffortCacheInvalidation(): void {
  if (effortInvalidationAttached || typeof document === 'undefined') return
  effortInvalidationAttached = true
  onThemeStyleChange(() => {
    effortThemeVersion += 1
    compactWidthCache.clear()
  })
  document.fonts?.addEventListener?.('loadingdone', () => {
    compactWidthCache.clear()
  })
}

function compactWidthCacheKey(label: string): string {
  if (typeof document === 'undefined') return label
  const root = document.documentElement
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  const fonts = typeof document.fonts !== 'undefined' ? document.fonts.status : ''
  return [
    root.dataset.uiSize ?? '',
    root.dataset.textSize ?? '',
    root.style.getPropertyValue('--zoom'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-theme') ?? '',
    root.getAttribute('data-font-ui') ?? '',
    root.style.getPropertyValue('--user-ui-face'),
    fonts,
    String(dpr),
    String(effortThemeVersion),
    label,
  ].join('|')
}

function readCachedCompactWidth(label: string): number | null {
  if (!label) return null
  ensureEffortCacheInvalidation()
  return compactWidthCache.get(compactWidthCacheKey(label)) ?? null
}

function writeCachedCompactWidth(label: string, width: number): void {
  if (!label || width <= 20) return
  ensureEffortCacheInvalidation()
  const key = compactWidthCacheKey(label)
  compactWidthCache.delete(key)
  compactWidthCache.set(key, width)
  if (compactWidthCache.size > MAX_COMPACT_WIDTH_CACHE) {
    const oldest = compactWidthCache.keys().next().value
    if (oldest !== undefined) compactWidthCache.delete(oldest)
  }
}

/** How long the capsule's thumb slides to a chosen level, as `.k-ef-morph__thumb` has it. */
const THUMB_GLIDE_MS = 230

function MorphEffort({
  levels,
  activeIdx,
  label,
  labelId,
  disabled,
  defaultExpanded,
  groupRef,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps & { defaultExpanded: boolean }) {
  const n = levels.length
  const activeLabel = levels[activeIdx]?.label ?? ''
  const capsuleRef = useRef<HTMLDivElement>(null)
  const compactRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLSpanElement>(null)
  const collapseTimerRef = useRef<number | null>(null)
  const lastThumbIdxRef = useRef<number | null>(null)
  const wasExpandedRef = useRef(false)
  const activeIdxRef = useRef(activeIdx)
  const lastThumbStyleRef = useRef<{ x: string; w: string } | null>(null)
  // When the thumb's slide ends, and whether a drag holds the thumb.
  const glideEndRef = useRef(0)
  const scrubbingRef = useRef(false)
  const lastTrackSizeRef = useRef<{ clientWidth: number; scrollWidth: number }>({
    clientWidth: -1,
    scrollWidth: -1,
  })
  const [hovered, setHovered] = useState(false)
  const [focusedWithin, setFocusedWithin] = useState(false)
  const [touchExpanded, setTouchExpanded] = useState(false)
  const [measuredCompact, setMeasuredCompact] = useState<{ label: string; width: number } | null>(
    null,
  )
  const cachedCompactWidth = readCachedCompactWidth(activeLabel)
  const compactWidth =
    cachedCompactWidth ?? (measuredCompact?.label === activeLabel ? measuredCompact.width : null)

  const expanded = defaultExpanded || hovered || focusedWithin || touchExpanded

  const measureClientSegments = useCallback((): SegmentBound[] => {
    const full = groupRef.current
    if (!full) return []
    const btns = full.querySelectorAll<HTMLButtonElement>('[data-ef-idx]')
    const out: SegmentBound[] = []
    for (const btn of btns) {
      const rect = btn.getBoundingClientRect()
      out.push({ left: rect.left, width: rect.width })
    }
    return out
  }, [groupRef])

  // `position` is a level's index, or a point between two while the thumb is dragged. Without
  // `glide` the thumb is just there, as when the track itself changes size; a slide under way
  // bends to the new place instead of being cut short.
  const syncThumb = useCallback(
    (position: number, glide: boolean) => {
      const full = groupRef.current
      const thumb = thumbRef.current
      if (!full || !thumb) return
      const btns = full.querySelectorAll<HTMLButtonElement>('[data-ef-idx]')
      if (btns.length === 0) return
      // Phase 1: perform all geometry reads before any style or dataset writes.
      const fullRect = full.getBoundingClientRect()
      const fullClientWidth = full.clientWidth
      const fullScrollWidth = full.scrollWidth
      const fullScrollLeft = full.scrollLeft
      const segments: SegmentBound[] =
        fullRect.width > 0
          ? normalizeSegmentBounds(
              fullRect.left,
              fullClientWidth,
              fullRect.width,
              fullScrollLeft,
              Array.from(btns, (btn) => {
                const rect = btn.getBoundingClientRect()
                return { left: rect.left, width: rect.width }
              }),
            )
          : Array.from(btns, (btn) => ({ left: btn.offsetLeft, width: btn.offsetWidth }))
      lastTrackSizeRef.current = { clientWidth: fullClientWidth, scrollWidth: fullScrollWidth }
      const geom = computeThumbGeometryAt(segments, position)
      if (!geom) return
      // Phase 2: write style properties only when changed.
      const nextX = `${geom.x}px`
      const nextW = `${geom.width}px`
      const prevStyle = lastThumbStyleRef.current
      if (prevStyle && prevStyle.x === nextX && prevStyle.w === nextW) return
      lastThumbStyleRef.current = { x: nextX, w: nextW }
      const now = performance.now()
      if (glide || now < glideEndRef.current) {
        glideEndRef.current = now + THUMB_GLIDE_MS
        delete thumb.dataset.snap
      } else {
        thumb.dataset.snap = ''
      }
      full.style.setProperty('--ef-thumb-x', nextX)
      full.style.setProperty('--ef-thumb-w', nextW)
    },
    [groupRef],
  )

  useLayoutEffect(() => {
    const el = compactRef.current
    if (!el) return
    const commitWidth = (w: number) => {
      if (w <= 20) return
      writeCachedCompactWidth(activeLabel, w)
      setMeasuredCompact((prev) =>
        prev !== null && prev.label === activeLabel && prev.width === w
          ? prev
          : { label: activeLabel, width: w },
      )
    }
    if (readCachedCompactWidth(activeLabel) === null) {
      commitWidth(Math.ceil(el.offsetWidth) + 4)
    }
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1]
      const inlineSize = entry?.borderBoxSize?.[0]?.inlineSize ?? entry?.contentRect.width
      const w =
        typeof inlineSize === 'number' && inlineSize > 0
          ? Math.round(inlineSize) + 4
          : Math.ceil(el.offsetWidth) + 4
      commitWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [activeLabel])

  useLayoutEffect(() => {
    activeIdxRef.current = activeIdx
    const wasExpanded = wasExpandedRef.current
    wasExpandedRef.current = expanded
    if (!expanded) return
    const isInitial = lastThumbIdxRef.current === null || !wasExpanded
    const idxChanged = lastThumbIdxRef.current !== activeIdx
    lastThumbIdxRef.current = activeIdx
    // A drag places the thumb itself, between the levels it passes.
    if (!scrubbingRef.current) syncThumb(activeIdx, !isInitial && idxChanged)

    const full = groupRef.current
    const track = lastTrackSizeRef.current
    if (full && track.scrollWidth > track.clientWidth) {
      const activeBtn = full.querySelector<HTMLButtonElement>(`[data-ef-idx="${activeIdx}"]`)
      if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
        activeBtn.scrollIntoView({ inline: 'nearest', block: 'nearest' })
      }
    }
  }, [activeIdx, levels, expanded, groupRef, syncThumb])

  useLayoutEffect(() => {
    if (!expanded) return
    const full = groupRef.current
    const capsule = capsuleRef.current
    if (!full) return
    let lastInlineWidth = -1
    const onResize = (entries: ResizeObserverEntry[]) => {
      const entry = entries[entries.length - 1]
      const inlineSize = entry?.borderBoxSize?.[0]?.inlineSize ?? entry?.contentRect.width
      if (typeof inlineSize === 'number' && inlineSize === lastInlineWidth) {
        const prev = lastTrackSizeRef.current
        if (full.clientWidth === prev.clientWidth && full.scrollWidth === prev.scrollWidth) return
      }
      if (typeof inlineSize === 'number') lastInlineWidth = inlineSize
      if (!scrubbingRef.current) syncThumb(activeIdxRef.current, false)
    }
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null
    ro?.observe(full)
    const onTransitionEnd = (e: TransitionEvent) => {
      // The thumb's own width slides too; only the capsule's says the track has opened.
      if (e.target !== capsule || e.propertyName !== 'width' || scrubbingRef.current) return
      syncThumb(activeIdxRef.current, false)
    }
    capsule?.addEventListener('transitionend', onTransitionEnd)
    return () => {
      ro?.disconnect()
      capsule?.removeEventListener('transitionend', onTransitionEnd)
    }
  }, [expanded, groupRef, syncThumb])

  useEffect(
    () => () => {
      if (collapseTimerRef.current !== null) window.clearTimeout(collapseTimerRef.current)
    },
    [],
  )

  const scheduleTouchCollapse = useCallback(() => {
    if (!touchExpanded || defaultExpanded) return
    if (collapseTimerRef.current !== null) window.clearTimeout(collapseTimerRef.current)
    collapseTimerRef.current = window.setTimeout(() => {
      setTouchExpanded(false)
      collapseTimerRef.current = null
    }, 220)
  }, [touchExpanded, defaultExpanded])

  const scrub = useHorizontalScrub({
    trackRef: capsuleRef,
    count: n,
    enabled: !disabled && expanded,
    measureSegments: measureClientSegments,
    onMove: (sample) => {
      scrubbingRef.current = true
      syncThumb(sample.floatPos, true)
      onChoose(sample.snapIdx)
    },
    onCommit: (sample) => {
      // Settles on the level that is chosen; one chosen by the release itself follows in the effect.
      scrubbingRef.current = false
      syncThumb(activeIdxRef.current, true)
      onChoose(sample.snapIdx)
      scheduleTouchCollapse()
    },
  })

  return (
    <div
      className="k-ef-morph"
      data-expanded={expanded ? '' : undefined}
      style={
        {
          ['--ef-n' as string]: n,
          ['--ef-idx' as string]: activeIdx,
          ...(compactWidth ? { ['--ef-cap-w' as string]: `${compactWidth}px` } : {}),
        } as CSSProperties
      }
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse' && !isCoarsePointer()) setHovered(true)
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setHovered(false)
      }}
    >
      <div className="k-ef-morph__left">
        <span className="k-ef-morph__icon">
          <Glyph icon={BulbIcon} size={16} />
        </span>
        <span className="k-ef-morph__label" id={labelId}>
          {label}
        </span>
      </div>

      <div className="k-ef-morph__right">
        <div ref={capsuleRef} className="k-ef-morph__capsule" {...scrub}>
          <div
            ref={compactRef}
            className="k-ef-morph__compact"
            aria-hidden={expanded || undefined}
            onClick={(e) => {
              if (disabled) return
              e.stopPropagation()
              if (isCoarsePointer()) {
                setTouchExpanded(true)
              } else {
                onChoose(activeIdx + 1)
              }
            }}
          >
            <span className="k-ef-morph__chev" aria-hidden="true">
              <Glyph icon={ArrowLeft01Icon} size={12} />
            </span>
            <span className="k-ef-morph__word">{levels[activeIdx]?.label}</span>
          </div>

          <div
            ref={groupRef}
            className="k-ef-morph__full"
            role="radiogroup"
            aria-labelledby={labelId}
            onKeyDown={onRadioKeyDown}
            onWheel={(e) => {
              const full = e.currentTarget
              if (full.scrollWidth <= full.clientWidth) return
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                full.scrollLeft += e.deltaY
                e.preventDefault()
              }
            }}
            onFocus={() => setFocusedWithin(true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setFocusedWithin(false)
              }
            }}
          >
            <span ref={thumbRef} className="k-ef-morph__thumb" aria-hidden="true" />
            {levels.map((lv, i) => (
              <button
                key={lv.id}
                type="button"
                role="radio"
                disabled={disabled}
                aria-checked={i === activeIdx}
                tabIndex={i === activeIdx ? 0 : -1}
                data-ef-idx={i}
                title={lv.label}
                className="k-ef-morph__btn"
                onFocus={(e) => {
                  if (typeof e.currentTarget.scrollIntoView === 'function') {
                    e.currentTarget.scrollIntoView({ inline: 'nearest', block: 'nearest' })
                  }
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  onChoose(i)
                  scheduleTouchCollapse()
                }}
              >
                {lv.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function VernierEffort({
  levels,
  activeIdx,
  label,
  labelId,
  disabled,
  groupRef,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps) {
  const n = levels.length
  const wellRef = useRef<HTMLDivElement>(null)
  const rulerRef = useRef<HTMLDivElement>(null)
  const [scrubPos, setScrubPos] = useState<number | null>(null)

  const ticks = useMemo(() => {
    const subdiv = 6
    const totalSteps = Math.max(1, (n - 1) * subdiv)
    const out: { lv: number; pct: number; isMajor: boolean; h: number }[] = []
    for (let s = 0; s <= totalSteps; s++) {
      const lv = n > 1 ? s / subdiv : 0
      const pct = n > 1 ? ((lv + 0.5) / n) * 100 : 50
      const isMajor = s % subdiv === 0
      const norm = Math.max(0, Math.min(1, lv / Math.max(1, n - 1)))
      const h = isMajor ? 5.8 + norm * 2.8 : 3.2 + norm * 2.2
      out.push({ lv, pct, isMajor, h })
    }
    return out
  }, [n])

  const updateTickSwell = useCallback((sample: ScrubSample | null) => {
    const tickEls = rulerRef.current?.querySelectorAll<HTMLElement>('.k-ef-vernier__tick')
    if (!tickEls) return
    if (!sample) {
      tickEls.forEach((el) => el.style.setProperty('--ef-swell', '1'))
      return
    }
    const hoverPct = sample.rel * 100
    tickEls.forEach((el) => {
      const pct = Number(el.dataset.pct ?? 0)
      const dist = Math.abs(pct - hoverPct)
      const boost = dist < 11 ? 1 + 0.42 * Math.cos((dist / 11) * (Math.PI / 2)) : 1
      el.style.setProperty('--ef-swell', boost.toFixed(3))
    })
  }, [])

  const scrub = useHorizontalScrub({
    trackRef: wellRef,
    count: n,
    enabled: !disabled,
    onMove: (sample) => {
      setScrubPos(sample.floatPos)
      onChoose(sample.snapIdx)
    },
    onCommit: (sample) => {
      setScrubPos(null)
      onChoose(sample.snapIdx)
    },
    onHover: updateTickSwell,
  })

  const pos = scrubPos ?? activeIdx

  return (
    <div
      className="k-ef-vernier"
      style={
        {
          ['--ef-n' as string]: n,
          ['--ef-pos' as string]: pos,
        } as CSSProperties
      }
    >
      <div className="k-ef-vernier__head">
        <span className="k-ef-vernier__title" id={labelId}>
          {label}
        </span>
        <span className="k-ef-vernier__readout" aria-hidden="true">
          <span className="k-ef-vernier__frac">
            {activeIdx + 1}/{n}
          </span>
          <span className="k-ef-vernier__leds">
            {levels.map((lv, i) => (
              <i key={lv.id} data-on={i <= activeIdx ? '' : undefined} />
            ))}
          </span>
        </span>
      </div>

      <div ref={wellRef} className="k-ef-vernier__well" {...scrub}>
        <span className="k-ef-vernier__prog" aria-hidden="true" />
        <span className="k-ef-vernier__thumb" aria-hidden="true" />
        <div
          ref={groupRef}
          className="k-ef-vernier__stops"
          role="radiogroup"
          aria-labelledby={labelId}
          onKeyDown={onRadioKeyDown}
        >
          {levels.map((lv, i) => (
            <button
              key={lv.id}
              type="button"
              role="radio"
              disabled={disabled}
              aria-checked={i === activeIdx}
              tabIndex={i === activeIdx ? 0 : -1}
              data-ef-idx={i}
              className="k-ef-vernier__btn"
              {...fullName(lv)}
              onClick={() => onChoose(i)}
            >
              {lv.short ?? lv.label}
            </button>
          ))}
        </div>
        <div ref={rulerRef} className="k-ef-vernier__ruler" aria-hidden="true">
          {ticks.map((tk, idx) => (
            <span
              key={idx}
              className="k-ef-vernier__tick"
              data-pct={tk.pct.toFixed(2)}
              data-major={tk.isMajor ? '' : undefined}
              data-lit={tk.lv <= pos + 0.04 ? '' : undefined}
              style={
                {
                  left: `${tk.pct.toFixed(2)}%`,
                  ['--ef-th' as string]: `${tk.h.toFixed(1)}px`,
                } as CSSProperties
              }
            />
          ))}
        </div>
      </div>
    </div>
  )
}

function SpectrumEffort({
  levels,
  activeIdx,
  rank,
  label,
  labelId,
  disabled,
  groupRef,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps & { rank: EffortRank }) {
  const n = levels.length
  const trackRef = useRef<HTMLDivElement>(null)
  const prevIdxRef = useRef(activeIdx)
  const [pulseGen, setPulseGen] = useState(0)

  useEffect(() => {
    if (activeIdx > prevIdxRef.current) {
      setPulseGen((g) => g + 1)
    }
    prevIdxRef.current = activeIdx
  }, [activeIdx])

  const scrub = useHorizontalScrub({
    trackRef,
    count: n,
    enabled: !disabled,
    onMove: (sample) => onChoose(sample.snapIdx),
    onCommit: (sample) => onChoose(sample.snapIdx),
  })

  return (
    <div
      className="k-ef-spec"
      data-rank={rank}
      style={
        {
          ['--ef-n' as string]: n,
          ['--ef-idx' as string]: activeIdx,
        } as CSSProperties
      }
    >
      <div className="k-ef-spec__head">
        <span className="k-ef-spec__title" id={labelId}>
          {label}
        </span>
        <span className="k-ef-spec__tier" aria-hidden="true">
          {levels[activeIdx]?.label}
        </span>
      </div>

      <div
        ref={(node) => {
          trackRef.current = node
          groupRef.current = node
        }}
        className="k-ef-spec__track"
        role="radiogroup"
        aria-labelledby={labelId}
        onKeyDown={onRadioKeyDown}
        {...scrub}
      >
        <span className="k-ef-spec__trail" aria-hidden="true">
          {pulseGen > 0 && <span key={pulseGen} className="k-ef-spec__sheen" data-pulse="" />}
        </span>
        <span className="k-ef-spec__thumb" aria-hidden="true" />
        {levels.map((lv, i) => (
          <button
            key={lv.id}
            type="button"
            role="radio"
            disabled={disabled}
            aria-checked={i === activeIdx}
            tabIndex={i === activeIdx ? 0 : -1}
            data-passed={i < activeIdx ? '' : undefined}
            data-ef-idx={i}
            className="k-ef-spec__btn"
            {...fullName(lv)}
            onClick={() => onChoose(i)}
          >
            <span className="k-ef-spec__word">{lv.short ?? lv.label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

function HarmonicEffort({
  levels,
  activeIdx,
  rank,
  label,
  labelId,
  disabled,
  groupRef,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps & { rank: EffortRank }) {
  const n = levels.length
  const chamberRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const prevIdxRef = useRef(activeIdx)
  const waveRef = useRef({
    curX: (activeIdx + 0.5) / Math.max(1, n),
    targetX: (activeIdx + 0.5) / Math.max(1, n),
    amp: [1.4, 3.4, 5.8, 8.0][rank],
    targetAmp: [1.4, 3.4, 5.8, 8.0][rank],
    rank,
    activeIdx,
    count: n,
    pulse: null as { from: number; to: number; start: number; dur: number } | null,
  })

  useEffect(() => {
    const ws = waveRef.current
    const fromX = (prevIdxRef.current + 0.5) / Math.max(1, n)
    const toX = (activeIdx + 0.5) / Math.max(1, n)
    ws.targetX = toX
    ws.rank = rank
    ws.activeIdx = activeIdx
    ws.count = n
    ws.targetAmp = [1.4, 3.4, 5.8, 8.0][rank]
    if (prefersReducedMotion()) {
      ws.curX = toX
      ws.amp = ws.targetAmp
      ws.pulse = null
    } else if (prevIdxRef.current !== activeIdx) {
      ws.pulse = { from: fromX, to: toX, start: performance.now(), dur: 300 }
    }
    prevIdxRef.current = activeIdx
  }, [activeIdx, rank, n])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let rafId = 0
    let drawnReduced: boolean | null = null

    const readPalette = () => {
      const cs = getComputedStyle(canvas)
      const pick = (name: string) => cs.getPropertyValue(name).trim() || 'transparent'
      return {
        line: pick('--effort-wave-line'),
        node: pick('--effort-wave-node'),
        nodeOn: pick('--effort-wave-node-on'),
        blue: pick('--effort-wave-blue'),
        violet: pick('--effort-wave-violet'),
        haloBlue: pick('--effort-wave-halo-blue'),
        haloViolet: pick('--effort-wave-halo-violet'),
        haloClear: pick('--effort-wave-halo-clear'),
      }
    }

    let palette = readPalette()
    const initialRect = canvas.getBoundingClientRect()
    let width = Math.max(12, Math.round(initialRect.width))
    let height = Math.max(12, Math.round(initialRect.height))

    const stop = () => {
      if (!rafId) return
      cancelAnimationFrame(rafId)
      rafId = 0
    }

    const drawFrame = (now: number) => {
      rafId = 0
      if (!canvas.isConnected) return
      const reduced = prefersReducedMotion()
      const paused = isMotionPaused()
      const dpr = window.devicePixelRatio || 1
      const w = width
      const h = height
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr
        canvas.height = h * dpr
      }

      const ws = waveRef.current
      if (reduced) {
        ws.curX = ws.targetX
        ws.amp = ws.targetAmp
        ws.pulse = null
      } else {
        ws.curX += (ws.targetX - ws.curX) * 0.18
        ws.amp += (ws.targetAmp - ws.amp) * 0.14
      }

      ctx.save()
      ctx.scale(dpr, dpr)
      ctx.clearRect(0, 0, w, h)

      const midY = h * 0.54

      ctx.globalAlpha = 1
      ctx.strokeStyle = palette.line
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(8, midY)
      ctx.lineTo(w - 8, midY)
      ctx.stroke()

      for (let i = 0; i < ws.count; i++) {
        const nx = ((i + 0.5) / ws.count) * w
        ctx.fillStyle = i <= ws.activeIdx ? palette.nodeOn : palette.node
        ctx.beginPath()
        ctx.arc(nx, h - 2.5, 1.3, 0, Math.PI * 2)
        ctx.fill()
      }

      let pulseX = -1
      let pulseBoost = 0
      if (ws.pulse) {
        const p = Math.min(1, (now - ws.pulse.start) / ws.pulse.dur)
        const ease = 1 - Math.pow(1 - p, 3)
        pulseX = ws.pulse.from + (ws.pulse.to - ws.pulse.from) * ease
        pulseBoost = Math.sin(p * Math.PI) * 5.5
        if (p >= 1) ws.pulse = null
      }

      const strands = ws.rank + 1
      const freqBase = [1.8, 3.0, 4.4, 6.2][ws.rank]
      const speedBase = [0.0018, 0.0028, 0.004, 0.0054][ws.rank]

      for (let s = 0; s < strands; s++) {
        ctx.beginPath()
        const phase = (reduced ? 0.6 : now * speedBase) * (1 + s * 0.24) + s * 1.15
        const strandScale = 1 - s * 0.22
        const isViolet = ws.rank >= 3 && s === 1
        ctx.globalAlpha = Math.max(0.2, 0.86 - s * 0.18)
        ctx.strokeStyle = isViolet ? palette.violet : palette.blue
        ctx.lineWidth = s === 0 ? 1.55 : 1.05

        for (let px = 6; px <= w - 6; px += 2) {
          const u = (px - 6) / Math.max(1, w - 12)
          const edgePin = Math.sin(u * Math.PI)
          const distFocus = (u - ws.curX) / 0.26
          const focusEnv = 0.28 + 0.72 * Math.exp(-(distFocus * distFocus))
          let localAmp = ws.amp * strandScale * edgePin * focusEnv

          if (pulseX >= 0) {
            const dp = (u - pulseX) / 0.09
            localAmp += pulseBoost * strandScale * Math.exp(-(dp * dp)) * edgePin
          }

          const y = midY + Math.sin(u * Math.PI * freqBase * 2 - phase) * localAmp
          if (px === 6) ctx.moveTo(px, y)
          else ctx.lineTo(px, y)
        }
        ctx.stroke()
      }

      ctx.globalAlpha = 1
      const fx = ws.curX * w
      const grad = ctx.createRadialGradient(fx, midY, 0, fx, midY, 12)
      grad.addColorStop(0, ws.rank >= 3 ? palette.haloViolet : palette.haloBlue)
      grad.addColorStop(1, palette.haloClear)
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.arc(fx, midY, 12, 0, Math.PI * 2)
      ctx.fill()

      ctx.restore()
      drawnReduced = reduced

      if (!reduced && !paused) {
        rafId = requestAnimationFrame(drawFrame)
      }
    }

    const scheduleOnce = () => {
      stop()
      rafId = requestAnimationFrame(drawFrame)
    }

    const syncMotion = (restyle = false) => {
      if (restyle) palette = readPalette()
      if (isMotionPaused()) {
        if (drawnReduced !== null && !restyle) {
          stop()
          return
        }
        scheduleOnce()
        return
      }
      if (prefersReducedMotion()) {
        stop()
        if (restyle || drawnReduced !== true) {
          scheduleOnce()
        }
        return
      }
      if (restyle || !rafId) {
        scheduleOnce()
      }
    }

    scheduleOnce()

    const mo = new MutationObserver((records) => {
      const restyle = records.some(
        (r) =>
          r.attributeName === 'data-theme' ||
          r.attributeName === 'style' ||
          r.attributeName === 'class',
      )
      syncMotion(restyle)
    })
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-theme',
        'data-reduce-motion',
        'data-window-blurred',
        'data-page-hidden',
        'style',
        'class',
      ],
    })
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            const entry = entries.at(-1)
            if (entry) {
              const box = entry.borderBoxSize?.[0]
              const nextW = Math.max(12, Math.round(box ? box.inlineSize : entry.contentRect.width))
              const nextH = Math.max(12, Math.round(box ? box.blockSize : entry.contentRect.height))
              if (nextW === width && nextH === height && drawnReduced !== null) return
              width = nextW
              height = nextH
            }
            scheduleOnce()
          })
        : null
    ro?.observe(canvas)

    const onMotionChange = () => syncMotion(false)
    const unsubVisibility = subscribePageVisibility(onMotionChange)
    const unsubBlur = subscribeWindowBlurred(onMotionChange)
    const unsubThemeStyle = onThemeStyleChange(() => syncMotion(true))
    const mql =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    mql?.addEventListener('change', onMotionChange)

    return () => {
      stop()
      mo.disconnect()
      ro?.disconnect()
      unsubVisibility()
      unsubBlur()
      unsubThemeStyle()
      mql?.removeEventListener('change', onMotionChange)
    }
  }, [activeIdx, rank, n])

  const scrub = useHorizontalScrub({
    trackRef: chamberRef,
    count: n,
    enabled: !disabled,
    onMove: (sample) => onChoose(sample.snapIdx),
    onCommit: (sample) => onChoose(sample.snapIdx),
  })

  return (
    <div
      className="k-ef-wave"
      data-rank={rank}
      style={
        {
          ['--ef-n' as string]: n,
          ['--ef-idx' as string]: activeIdx,
        } as CSSProperties
      }
    >
      <div className="k-ef-wave__head">
        <span className="k-ef-wave__title" id={labelId}>
          {label}
        </span>
        <span className="k-ef-wave__freq" aria-hidden="true">
          <span className="k-ef-wave__dot" />
          <span>{rank + 1}×</span>
        </span>
      </div>

      <div ref={chamberRef} className="k-ef-wave__chamber" {...scrub}>
        <div className="k-ef-wave__canvas-wrap" aria-hidden="true">
          <canvas ref={canvasRef} className="k-ef-wave__canvas" />
        </div>
        <div
          ref={groupRef}
          className="k-ef-wave__track"
          role="radiogroup"
          aria-labelledby={labelId}
          onKeyDown={onRadioKeyDown}
        >
          <span className="k-ef-wave__thumb" aria-hidden="true" />
          {levels.map((lv, i) => (
            <button
              key={lv.id}
              type="button"
              role="radio"
              disabled={disabled}
              aria-checked={i === activeIdx}
              tabIndex={i === activeIdx ? 0 : -1}
              data-ef-idx={i}
              className="k-ef-wave__btn"
              {...fullName(lv)}
              onClick={() => onChoose(i)}
            >
              {lv.short ?? lv.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function ClassicEffort({
  levels,
  activeIdx,
  label,
  labelId,
  disabled,
  groupRef,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps) {
  const n = levels.length
  return (
    <div
      className="k-ef-classic"
      style={
        {
          ['--ef-n' as string]: n,
          ['--ef-idx' as string]: activeIdx,
        } as CSSProperties
      }
    >
      <div className="k-ef-classic__head">
        <span className="k-ef-classic__label" id={labelId}>
          {label}
        </span>
      </div>
      <div
        ref={groupRef}
        className="k-ef-classic__track"
        role="radiogroup"
        aria-labelledby={labelId}
        onKeyDown={onRadioKeyDown}
      >
        <span className="k-ef-classic__thumb" aria-hidden="true" />
        {levels.map((lv, i) => (
          <button
            key={lv.id}
            type="button"
            role="radio"
            disabled={disabled}
            aria-checked={i === activeIdx}
            tabIndex={i === activeIdx ? 0 : -1}
            data-ef-idx={i}
            className="k-ef-classic__btn"
            {...fullName(lv)}
            onClick={() => onChoose(i)}
          >
            {lv.short ?? lv.label}
          </button>
        ))}
      </div>
    </div>
  )
}
