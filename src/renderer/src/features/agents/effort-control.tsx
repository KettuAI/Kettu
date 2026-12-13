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
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import { EFFORT_STYLES, type EffortStyle } from '@shared/settings'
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

export interface EffortControlProps {
  levels: readonly EffortItem[]
  value: string
  onChange: (id: string) => void
  label: string
  style: EffortStyle
  onStyleChange?: (next: EffortStyle) => void
  unavailable?: string
  unavailableHint?: string
  disabled?: boolean
  defaultExpanded?: boolean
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

/** Ambient depth glow rendered inside ModelPicker's floor glow slot. */
export function EffortAmbientGlow({ rank }: { rank: EffortRank }) {
  return (
    <div className="k-ef-glow" data-rank={rank} aria-hidden="true">
      <div className="k-ef-glow__orb" />
    </div>
  )
}

/** Ascending micro depth bars shown next to the effort name on the composer trigger button. */
export function EffortTriggerBars({ total, activeIndex }: { total: number; activeIndex: number }) {
  if (total <= 0 || activeIndex < 0) return null
  return (
    <span className="k-ef-trig-bars" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => {
        const h = Math.round(4 + (i / Math.max(1, total - 1)) * 6)
        return (
          <i key={i} style={{ height: `${h}px` }} data-on={i <= activeIndex ? '' : undefined} />
        )
      })}
    </span>
  )
}

/** 4-layer progressive concentric prism mark lit by effort rank (1..4 layers). */
export function EffortPrismIcon({ rank, size = 18 }: { rank: EffortRank; size?: number }) {
  const r1 = rank >= 1 ? 1 : 0.22
  const r2 = rank >= 2 ? 1 : 0.16
  const r3 = rank >= 3 ? 1 : 0.1
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      className="k-ef-prism"
      data-rank={rank}
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="2.1" fill="currentColor" />
      <rect
        className="k-ef-prism__ring"
        x="5.6"
        y="5.6"
        width="8.8"
        height="8.8"
        rx="2.4"
        transform="rotate(45 10 10)"
        stroke="currentColor"
        strokeWidth="1.3"
        opacity={r1}
      />
      <circle
        className="k-ef-prism__ring"
        cx="10"
        cy="10"
        r="6.8"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeDasharray={rank >= 2 ? undefined : '2 2'}
        opacity={r2}
      />
      <path
        className="k-ef-prism__ring"
        d="M10 1.4v1.7M10 16.9v1.7M1.4 10h1.7M16.9 10h1.7"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        opacity={r3}
      />
    </svg>
  )
}

function LockGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="3.2"
        y="7"
        width="9.6"
        height="6.5"
        rx="1.8"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  )
}

function TuneGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 4.5h11M2.5 11.5h11"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <circle
        cx="6"
        cy="4.5"
        r="1.8"
        fill="var(--ui-mdpc-card)"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <circle
        cx="10.5"
        cy="11.5"
        r="1.8"
        fill="var(--ui-mdpc-card)"
        stroke="currentColor"
        strokeWidth="1.35"
      />
    </svg>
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
  onMove,
  onCommit,
  onHover,
}: {
  trackRef: RefObject<HTMLElement | null>
  count: number
  enabled: boolean
  onMove: (sample: ScrubSample) => void
  onCommit: (sample: ScrubSample) => void
  onHover?: (sample: ScrubSample | null) => void
}) {
  const dragState = useRef<{
    pointerId: number | null
    startX: number
    active: boolean
  }>({ pointerId: null, startX: 0, active: false })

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
      const sample = sampleTrack(el, count, e.clientX)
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
    [trackRef, count, enabled, onHover, onMove],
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
      onCommit(sampleTrack(el, count, e.clientX))
    },
    [trackRef, count, onCommit],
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

export function EffortControl({
  levels,
  value,
  onChange,
  label,
  style,
  onStyleChange,
  unavailable,
  unavailableHint,
  disabled = false,
  defaultExpanded = false,
}: EffortControlProps) {
  const { t } = useTranslation('composer')
  const labelId = useId()
  const wrapRef = useRef<HTMLDivElement>(null)
  const groupRef = useRef<HTMLDivElement>(null)
  const [quickOpen, setQuickOpen] = useState(false)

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

  useEffect(() => {
    if (!quickOpen) return
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setQuickOpen(false)
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [quickOpen])

  if (count === 0) {
    if (!unavailable) return null
    return (
      <div className="k-ef-unavail">
        <span className="k-ef-unavail__left">
          <span className="k-ef-unavail__icon">
            <LockGlyph />
          </span>
          <span className="k-ef-unavail__label">{label}</span>
        </span>
        <span className="k-ef-unavail__note" title={unavailableHint ?? unavailable}>
          {unavailable}
        </span>
      </div>
    )
  }

  const quickButton = onStyleChange ? (
    <button
      type="button"
      className="k-ef__quick-btn"
      data-open={quickOpen ? '' : undefined}
      title={t('controls.effortStyleSwitch')}
      aria-label={t('controls.effortStyleSwitch')}
      aria-expanded={quickOpen}
      onClick={(e) => {
        e.stopPropagation()
        setQuickOpen((prev) => !prev)
      }}
    >
      <TuneGlyph />
    </button>
  ) : null

  return (
    <div
      ref={wrapRef}
      className="k-ef-wrap"
      data-disabled={disabled ? '' : undefined}
      onContextMenu={(e) => {
        if (!onStyleChange) return
        e.preventDefault()
        setQuickOpen((prev) => !prev)
      }}
      onKeyDown={(e) => {
        if (quickOpen && e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          setQuickOpen(false)
        }
      }}
    >
      {quickOpen && onStyleChange && (
        <div
          className="k-ef__quick-pop"
          role="toolbar"
          aria-label={t('controls.effortStyleSwitch')}
        >
          {EFFORT_STYLES.map((opt) => (
            <button
              key={opt}
              type="button"
              className="k-ef__quick-opt"
              data-active={style === opt ? '' : undefined}
              onClick={(e) => {
                e.stopPropagation()
                setQuickOpen(false)
                if (opt !== style) onStyleChange(opt)
              }}
            >
              {t(`controls.effortStyles.${opt}`)}
            </button>
          ))}
        </div>
      )}

      {style === 'morph' && (
        <MorphEffort
          levels={levels}
          activeIdx={activeIdx}
          rank={rank}
          label={label}
          labelId={labelId}
          disabled={disabled}
          defaultExpanded={defaultExpanded}
          groupRef={groupRef}
          quickButton={quickButton}
          onChoose={chooseIndex}
          onRadioKeyDown={onRadioKeyDown}
        />
      )}

      {style === 'vernier' && (
        <VernierEffort
          levels={levels}
          activeIdx={activeIdx}
          label={label}
          labelId={labelId}
          disabled={disabled}
          groupRef={groupRef}
          quickButton={quickButton}
          onChoose={chooseIndex}
          onRadioKeyDown={onRadioKeyDown}
        />
      )}

      {style === 'spectrum' && (
        <SpectrumEffort
          levels={levels}
          activeIdx={activeIdx}
          rank={rank}
          label={label}
          labelId={labelId}
          disabled={disabled}
          groupRef={groupRef}
          quickButton={quickButton}
          onChoose={chooseIndex}
          onRadioKeyDown={onRadioKeyDown}
        />
      )}

      {style === 'harmonic' && (
        <HarmonicEffort
          levels={levels}
          activeIdx={activeIdx}
          rank={rank}
          label={label}
          labelId={labelId}
          disabled={disabled}
          groupRef={groupRef}
          quickButton={quickButton}
          onChoose={chooseIndex}
          onRadioKeyDown={onRadioKeyDown}
        />
      )}

      {style === 'classic' && (
        <ClassicEffort
          levels={levels}
          activeIdx={activeIdx}
          label={label}
          labelId={labelId}
          disabled={disabled}
          groupRef={groupRef}
          quickButton={quickButton}
          onChoose={chooseIndex}
          onRadioKeyDown={onRadioKeyDown}
        />
      )}
    </div>
  )
}

interface VariantSharedProps {
  levels: readonly EffortItem[]
  activeIdx: number
  label: string
  labelId: string
  disabled: boolean
  groupRef: RefObject<HTMLDivElement | null>
  quickButton: React.ReactNode
  onChoose: (idx: number) => void
  onRadioKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void
}

function MorphEffort({
  levels,
  activeIdx,
  rank,
  label,
  labelId,
  disabled,
  defaultExpanded,
  groupRef,
  quickButton,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps & { rank: EffortRank; defaultExpanded: boolean }) {
  const n = levels.length
  const capsuleRef = useRef<HTMLDivElement>(null)
  const compactRef = useRef<HTMLDivElement>(null)
  const collapseTimerRef = useRef<number | null>(null)
  const [hovered, setHovered] = useState(false)
  const [focusedWithin, setFocusedWithin] = useState(false)
  const [touchExpanded, setTouchExpanded] = useState(false)
  const [compactWidth, setCompactWidth] = useState<number | null>(null)

  const expanded = defaultExpanded || hovered || focusedWithin || touchExpanded

  useLayoutEffect(() => {
    const el = compactRef.current
    if (!el) return
    const measure = () => {
      const w = Math.ceil(el.offsetWidth) + 4
      if (w > 20) setCompactWidth(w)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [activeIdx, levels])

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
    onMove: (sample) => onChoose(sample.snapIdx),
    onCommit: (sample) => {
      onChoose(sample.snapIdx)
      scheduleTouchCollapse()
    },
  })

  return (
    <div
      className="k-ef-morph"
      data-expanded={expanded ? '' : undefined}
      data-rank={rank}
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
          <EffortPrismIcon rank={rank} size={18} />
        </span>
        <span className="k-ef-morph__label" id={labelId}>
          {label}
        </span>
        {quickButton}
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
            <span className="k-ef-morph__eq" aria-hidden="true">
              {levels.map((lv, i) => {
                const h = Math.round(4.5 + (i / Math.max(1, n - 1)) * 8)
                return (
                  <i
                    key={lv.id}
                    style={{ height: `${h}px` }}
                    data-on={i <= activeIdx ? '' : undefined}
                  />
                )
              })}
            </span>
            <span className="k-ef-morph__word">{levels[activeIdx]?.label}</span>
          </div>

          <div
            ref={groupRef}
            className="k-ef-morph__full"
            role="radiogroup"
            aria-labelledby={labelId}
            onKeyDown={onRadioKeyDown}
            onFocus={() => setFocusedWithin(true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setFocusedWithin(false)
              }
            }}
          >
            <span className="k-ef-morph__thumb" aria-hidden="true" />
            {levels.map((lv, i) => (
              <button
                key={lv.id}
                type="button"
                role="radio"
                disabled={disabled}
                aria-checked={i === activeIdx}
                tabIndex={i === activeIdx ? 0 : -1}
                data-ef-idx={i}
                className="k-ef-morph__btn"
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
  quickButton,
  onChoose,
  onRadioKeyDown,
}: VariantSharedProps) {
  const n = levels.length
  const rootRef = useRef<HTMLDivElement>(null)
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
      ref={rootRef}
      className="k-ef-vernier"
      style={
        {
          ['--ef-n' as string]: n,
          ['--ef-pos' as string]: pos,
        } as CSSProperties
      }
    >
      <div className="k-ef-vernier__head">
        <span className="k-ef-vernier__title">
          <span id={labelId}>{label}</span>
          {quickButton}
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
              onClick={() => onChoose(i)}
            >
              {lv.label}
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
  quickButton,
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
        <span className="k-ef-spec__title">
          <span id={labelId}>{label}</span>
          {quickButton}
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
        {levels.map((lv, i) => {
          const litBars = Math.max(1, Math.round(((i + 1) / n) * 4))
          return (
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
              onClick={() => onChoose(i)}
            >
              <span className="k-ef-spec__bars" aria-hidden="true">
                {[1, 2, 3, 4].map((b) => (
                  <i
                    key={b}
                    style={{ height: `${2 + b * 1.65}px` }}
                    data-lit={b <= litBars ? '' : undefined}
                  />
                ))}
              </span>
              <span className="k-ef-spec__word">{lv.label}</span>
            </button>
          )
        })}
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
  quickButton,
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

      // Baseline reference rule and stop anchor dots.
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

      // Soft focal halo over the active stop.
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
        <span className="k-ef-wave__title">
          <span id={labelId}>{label}</span>
          {quickButton}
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
              onClick={() => onChoose(i)}
            >
              {lv.label}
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
  quickButton,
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
        {quickButton}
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
            onClick={() => onChoose(i)}
          >
            {lv.label}
          </button>
        ))}
      </div>
    </div>
  )
}
