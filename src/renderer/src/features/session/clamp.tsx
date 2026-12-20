import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { cn } from '@renderer/lib/utils'

interface Measured {
  el: HTMLElement
  setHeight: (height: number) => void
  height: number
  maxHeight: number
  open: boolean
}

const measuredBy = new Map<Element, Measured>()
const lastBlockSizes = new WeakMap<Element, number>()
let sharedObserver: ResizeObserver | null = null
// Heights committed on the next frame (out-of-view clamps or changes that keep visible clamp state).
const later = new Map<Measured, number>()
let laterFrame = 0
// Clamps resized while the shell is actively dragged are measured once when the drag finishes.
const deferredDuringResize = new Set<Measured>()
let stopShellResizeWatch: (() => void) | null = null

function commitLater(): void {
  laterFrame = 0
  const heights = [...later]
  later.clear()
  for (const [m, height] of heights) m.setHeight(height)
}

function flushMeasured(changed: Iterable<Measured>): void {
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 0
  const samples: { m: Measured; nextHeight: number; inView: boolean }[] = []

  // Phase 1: batch all layout reads across changed Clamp instances before any DOM/React write.
  for (const m of changed) {
    if (!m.el.isConnected) continue
    const nextHeight = m.el.scrollHeight
    if (nextHeight === m.height) continue
    const box = m.el.getBoundingClientRect()
    const inView = box.bottom > 0 && box.top < viewportHeight
    samples.push({ m, nextHeight, inView })
  }
  if (samples.length === 0) return

  // Phase 2: apply writes. Only Clamps in view whose clamped/tall boundary flips need synchronous
  // React commit so their first paint (or threshold crossing) matches in the same frame; expanded
  // height updates sync inline maxHeight directly and defer React state to the next frame.
  const syncNow: [Measured, number][] = []
  for (const { m, nextHeight, inView } of samples) {
    const prevHeight = m.height
    m.height = nextHeight
    if (!inView) {
      later.set(m, nextHeight)
      continue
    }
    const prevTall = prevHeight > m.maxHeight + 24
    const nextTall = nextHeight > m.maxHeight + 24
    if (prevTall !== nextTall) {
      later.delete(m)
      syncNow.push([m, nextHeight])
      continue
    }
    if (nextTall && m.open) {
      m.el.style.maxHeight = `${nextHeight}px`
    }
    later.set(m, nextHeight)
  }

  if (later.size > 0 && laterFrame === 0) laterFrame = requestAnimationFrame(commitLater)
  if (syncNow.length === 0) return
  flushSync(() => {
    for (const [m, height] of syncNow) m.setHeight(height)
  })
}

/**
 * One observer for every Clamp. Its callback runs after layout and before paint: it skips targets
 * whose block size did not change, batches reads before writes, and only runs `flushSync` when an
 * in-view Clamp crosses its clamped threshold so its first paint is already clamped.
 */
function observer(): ResizeObserver {
  sharedObserver ??= new ResizeObserver((entries) => {
    const changed = new Set<Measured>()
    for (const entry of entries) {
      const measured = measuredBy.get(entry.target)
      if (!measured) continue
      const blockSize = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
      if (lastBlockSizes.get(entry.target) === blockSize) continue
      lastBlockSizes.set(entry.target, blockSize)
      changed.add(measured)
    }
    if (changed.size === 0) return
    if (isShellResizing()) {
      for (const m of changed) deferredDuringResize.add(m)
      stopShellResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopShellResizeWatch?.()
        stopShellResizeWatch = null
        if (deferredDuringResize.size === 0) return
        const batch = [...deferredDuringResize]
        deferredDuringResize.clear()
        flushMeasured(batch)
      })
      return
    }
    flushMeasured(changed)
  })
  return sharedObserver
}

/**
 * Content cut at a height behind a fade, with a button that shows the rest. The height animates
 * like a disclosure. A little slack keeps content just over the limit from hiding two lines.
 */
export function Clamp({
  maxHeight,
  more,
  less,
  defaultOpen = false,
  resetKey,
  forceOpenNonce = 0,
  children,
  className,
  buttonClassName,
  footerExtra,
}: {
  maxHeight: number
  /** The button's label while clamped; defaults to "Show more". */
  more?: string
  /** The button's label while open; defaults to "Show less". */
  less?: string
  /** Whether to start expanded instead of clamped. */
  defaultOpen?: boolean
  /** Resets open state to `defaultOpen` when changed (e.g. a setting preference). */
  resetKey?: string
  /** Positive nonce that forces the clamp open when search jumps into this entry. */
  forceOpenNonce?: number
  children: ReactNode
  className?: string
  buttonClassName?: string
  /** 置于「显示更多 / 收起」同一行的附加注脚（如思考译文来源） */
  footerExtra?: ReactNode
}) {
  const { t } = useTranslation('session')
  const ref = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(0)
  const [open, setOpen] = useState(defaultOpen || forceOpenNonce > 0)
  const [seenKey, setSeenKey] = useState(resetKey)
  const [seenDefault, setSeenDefault] = useState(defaultOpen)
  const [seenForce, setSeenForce] = useState(forceOpenNonce)
  if (resetKey !== seenKey || defaultOpen !== seenDefault) {
    setSeenKey(resetKey)
    setSeenDefault(defaultOpen)
    setOpen(defaultOpen || forceOpenNonce > 0)
  }
  if (forceOpenNonce !== seenForce) {
    setSeenForce(forceOpenNonce)
    if (forceOpenNonce > 0) setOpen(true)
  }

  const measuredRef = useRef<Measured | null>(null)
  const latestPropsRef = useRef({ maxHeight, open })

  useLayoutEffect(() => {
    latestPropsRef.current = { maxHeight, open }
    const measured = measuredRef.current
    if (measured) {
      measured.maxHeight = maxHeight
      measured.open = open
    }
  }, [maxHeight, open])

  useLayoutEffect(() => {
    const el = ref.current
    const inner = innerRef.current
    if (!el || !inner || typeof ResizeObserver === 'undefined') return
    const measured: Measured = {
      el,
      setHeight,
      height: 0,
      maxHeight: latestPropsRef.current.maxHeight,
      open: latestPropsRef.current.open,
    }
    measuredRef.current = measured
    // Observe the inner wrapper too: the clamped box stops growing at max-height, and a stable
    // wrapper stays observed when Suspense swaps its fallback for Diff or Markdown.
    const targets = [el, inner]
    for (const target of targets) {
      measuredBy.set(target, measured)
      observer().observe(target)
    }
    return () => {
      measuredRef.current = null
      later.delete(measured)
      deferredDuringResize.delete(measured)
      if (later.size === 0 && laterFrame !== 0) {
        cancelAnimationFrame(laterFrame)
        laterFrame = 0
      }
      for (const target of targets) {
        sharedObserver?.unobserve(target)
        measuredBy.delete(target)
        lastBlockSizes.delete(target)
      }
      if (measuredBy.size === 0 && sharedObserver) {
        sharedObserver.disconnect()
        sharedObserver = null
        stopShellResizeWatch?.()
        stopShellResizeWatch = null
      }
    }
  }, [])

  const tall = height > maxHeight + 24
  const clamped = tall && !open
  const hasFooterExtra = footerExtra != null && footerExtra !== false
  const toggleButton = tall ? (
    <Button
      variant="quiet"
      size="xs"
      aria-expanded={open}
      className={cn('self-start', buttonClassName)}
      onClick={() => {
        const m = measuredRef.current
        if (m && later.has(m)) {
          const pending = later.get(m)!
          later.delete(m)
          setHeight(pending)
        }
        setOpen((o) => !o)
      }}
    >
      {open ? (less ?? t('clamp.less')) : (more ?? t('clamp.more'))}
    </Button>
  ) : null
  return (
    <>
      <div
        ref={ref}
        className={cn(
          'relative min-w-0 overflow-hidden transition-[max-height] duration-(--duration-base) ease-out-expo motion-reduce:transition-none',
          clamped && 'mask-b-from-[calc(100%-56px)] mask-b-to-100%',
          className,
        )}
        style={{
          maxHeight: clamped
            ? maxHeight
            : tall
              ? height
              : !open && height === 0
                ? maxHeight + 24
                : undefined,
        }}
      >
        <div ref={innerRef} className="min-w-0">
          {children}
        </div>
      </div>
      {hasFooterExtra ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {toggleButton}
          {toggleButton && (
            <span className="text-caption text-tertiary/50 select-none" aria-hidden="true">
              ·
            </span>
          )}
          {footerExtra}
        </div>
      ) : (
        toggleButton
      )}
    </>
  )
}
