import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react'
import { ArrowExpand01Icon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { copyOrTell } from '@renderer/lib/clipboard'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { cn } from '@renderer/lib/utils'

/**
 * Minimum inline scale floor relative to natural SVG width. Wide diagrams stop shrinking at 80%
 * of their intrinsic width so node labels remain legible and scroll smoothly within the stage.
 */
const MIN_PICTURE_SCALE = 0.8
const DRAG_THRESHOLD_PX = 3

type PictureOverflow = { left: boolean; right: boolean }

interface PictureInlineSize {
  border: number
  content: number
}

const pictureMeasures = new Map<Element, () => void>()
const pictureInlineSizes = new Map<Element, PictureInlineSize>()
let sharedPictureObserver: ResizeObserver | null = null
const deferredPictureMeasures = new Set<() => void>()
let stopPictureResizeWatch: (() => void) | null = null

function observePictureStage(targets: Element[], onResize: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {}
  sharedPictureObserver ??= new ResizeObserver((entries) => {
    const callbacks = new Set<() => void>()
    for (const entry of entries) {
      const border = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const content = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const prev = pictureInlineSizes.get(entry.target)
      if (prev && prev.border === border && prev.content === content) continue
      pictureInlineSizes.set(entry.target, { border, content })
      const cb = pictureMeasures.get(entry.target)
      if (cb) callbacks.add(cb)
    }
    if (callbacks.size === 0) return
    if (isShellResizing()) {
      for (const cb of callbacks) deferredPictureMeasures.add(cb)
      stopPictureResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopPictureResizeWatch?.()
        stopPictureResizeWatch = null
        if (deferredPictureMeasures.size === 0) return
        const batch = [...deferredPictureMeasures]
        deferredPictureMeasures.clear()
        for (const cb of batch) cb()
      })
      return
    }
    for (const cb of callbacks) cb()
  })
  for (const target of targets) {
    pictureMeasures.set(target, onResize)
    sharedPictureObserver.observe(target)
  }
  return () => {
    deferredPictureMeasures.delete(onResize)
    for (const target of targets) {
      sharedPictureObserver?.unobserve(target)
      pictureMeasures.delete(target)
      pictureInlineSizes.delete(target)
    }
    if (pictureMeasures.size === 0 && sharedPictureObserver) {
      sharedPictureObserver.disconnect()
      sharedPictureObserver = null
      stopPictureResizeWatch?.()
      stopPictureResizeWatch = null
    }
  }
}

function measureStageOverflow(el: HTMLElement): PictureOverflow {
  const max = el.scrollWidth - el.clientWidth
  return { left: el.scrollLeft > 1, right: el.scrollLeft < max - 1 }
}

function positiveWidth(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * The frame for code, shell output, SVG and diagrams in a reply. A quiet 32 px
 * header holds the block's name on the left and its actions on the right; compact
 * blocks omit the header entirely.
 */
export function BlockFrame({
  header,
  children,
  className,
  ...props
}: ComponentProps<'div'> & { header?: ReactNode }) {
  return (
    <div
      data-block-frame=""
      data-kettu-slot="code-block"
      className={cn('block-frame', className)}
      {...props}
    >
      {header !== undefined && (
        <div data-kettu-slot="code-block-header" className="block-frame-header">
          {header}
        </div>
      )}
      {children}
    </div>
  )
}

/**
 * A picture drawn from a block, an SVG or a diagram: transparent and borderless in the prose, with
 * a dedicated non-overlapping action strip above the diagram stage so hover controls never cover
 * diagram nodes. Wide diagrams clamp at a readable minimum scale floor and scroll horizontally
 * inside the bounded stage with edge fades and mouse drag-pan support. With `open`, double
 * clicking the picture or clicking the expand icon opens the frameless canvas viewer.
 */
export function BlockPicture({
  actions,
  open,
  paper,
  naturalWidth,
  width,
  style,
  onLoad,
  onDoubleClick,
  draggable,
  ...props
}: ComponentProps<'img'> & {
  actions: ReactNode
  open?: { label: string; onOpen: (picture: HTMLImageElement) => void }
  paper?: boolean
  /** Intrinsic CSS pixel width of the diagram or SVG, used to enforce the readable scale floor. */
  naturalWidth?: number
}) {
  const picture = useRef<HTMLImageElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const scrolledRef = useRef(false)
  const [loaded, setLoaded] = useState<{ src: string | undefined; width: number } | null>(null)
  const [overflow, setOverflow] = useState<PictureOverflow>({ left: false, right: false })
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startScrollLeft: number
    active: boolean
  } | null>(null)

  const intrinsicWidth =
    positiveWidth(naturalWidth) ??
    positiveWidth(width) ??
    (loaded !== null && loaded.src === props.src ? loaded.width : null)

  const updateOverflow = useCallback((forceDomRead = false) => {
    const el = stage.current
    if (!el) return
    const pic = picture.current
    const stageSize = pictureInlineSizes.get(el)
    const picSize = pic ? pictureInlineSizes.get(pic) : undefined
    let next: PictureOverflow
    if (!forceDomRead && stageSize && picSize) {
      if (picSize.border <= stageSize.content + 1) {
        scrolledRef.current = false
        next = { left: false, right: false }
      } else if (!scrolledRef.current && picSize.border > stageSize.border + 1) {
        next = { left: false, right: true }
      } else {
        next = measureStageOverflow(el)
        if (!next.left) scrolledRef.current = false
      }
    } else {
      next = measureStageOverflow(el)
      if (!next.left) scrolledRef.current = false
    }
    setOverflow((prev) => (prev.left === next.left && prev.right === next.right ? prev : next))
  }, [])

  useEffect(() => {
    const el = stage.current
    if (!el) return
    let frame = 0
    const onResize = () => updateOverflow(false)
    const onScroll = () => {
      scrolledRef.current = true
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        updateOverflow(true)
      })
    }
    const targets: Element[] = [el]
    if (picture.current) targets.push(picture.current)
    const stopObserving = observePictureStage(targets, onResize)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      stopObserving()
      el.removeEventListener('scroll', onScroll)
    }
  }, [updateOverflow, intrinsicWidth, props.src])

  const scrollable = overflow.left || overflow.right
  const opened = () => picture.current && open?.onOpen(picture.current)

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const measured = positiveWidth(event.currentTarget.naturalWidth)
    if (
      measured !== null &&
      positiveWidth(naturalWidth) === null &&
      positiveWidth(width) === null
    ) {
      setLoaded((prev) =>
        prev !== null && prev.src === props.src && prev.width === measured
          ? prev
          : { src: props.src, width: measured },
      )
    }
    requestAnimationFrame(() => updateOverflow(true))
    onLoad?.(event)
  }

  const handleStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!scrollable || event.pointerType !== 'mouse' || event.button !== 0) return
    const el = stage.current
    if (!el) return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScrollLeft: el.scrollLeft,
      active: false,
    }
  }

  const handleStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const el = stage.current
    if (!drag || !el || drag.pointerId !== event.pointerId) return
    const deltaX = event.clientX - drag.startX
    if (!drag.active) {
      if (Math.abs(deltaX) <= DRAG_THRESHOLD_PX) return
      drag.active = true
      setDragging(true)
      try {
        el.setPointerCapture(event.pointerId)
      } catch {
        // Ignore if pointer capture is unavailable in synthetic or detached environments.
      }
    }
    scrolledRef.current = true
    el.scrollLeft = drag.startScrollLeft - deltaX
  }

  const handleStagePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const el = stage.current
    if (drag.active) {
      setDragging(false)
      if (el?.hasPointerCapture(event.pointerId)) {
        try {
          el.releasePointerCapture(event.pointerId)
        } catch {
          // Ignore release failures when pointer already ended.
        }
      }
    }
    dragRef.current = null
  }

  const pictureStyle: CSSProperties | undefined =
    intrinsicWidth !== null
      ? ({
          ...style,
          '--picture-width': `${Math.round(intrinsicWidth)}px`,
          '--picture-min-width': `${Math.round(intrinsicWidth * MIN_PICTURE_SCALE)}px`,
        } as CSSProperties)
      : style

  return (
    <div
      data-block-frame=""
      data-paper={paper || undefined}
      data-scrollable={scrollable || undefined}
      className="block-picture"
    >
      <div className="block-picture-bar">
        <div className="block-picture-actions">
          {open && (
            <BlockAction label={open.label} onClick={opened}>
              <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={1.9} aria-hidden />
            </BlockAction>
          )}
          {actions}
        </div>
      </div>
      <div
        ref={stage}
        className="block-picture-stage"
        data-scrollable={scrollable || undefined}
        data-dragging={dragging || undefined}
        data-fade-left={overflow.left || undefined}
        data-fade-right={overflow.right || undefined}
        tabIndex={scrollable ? 0 : undefined}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
      >
        <img
          decoding="async"
          draggable={scrollable ? false : draggable}
          width={width}
          {...props}
          ref={picture}
          data-sized={intrinsicWidth !== null ? '' : undefined}
          style={pictureStyle}
          onLoad={handleLoad}
          onDoubleClick={open ? opened : onDoubleClick}
        />
      </div>
    </div>
  )
}

/** Pushes what follows it to the header's right end. */
export function BlockSpacer() {
  return <span aria-hidden className="flex-1" />
}

/** A 26 px icon button in a block's header, named by its tooltip. */
export function BlockAction({
  label,
  children,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="quiet"
            aria-label={label}
            className={cn('block-frame-action', className)}
            {...props}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

const COPY_TOOLS_HOST =
  '.block-frame-tools, .block-frame-float, .block-picture-actions, .command-bar-actions, [data-table-tools]'

/**
 * Copies `text` (or what the function returns, at the click) and shows a check for a moment. With
 * nothing to copy the clipboard keeps what it holds.
 */
export function BlockCopy({
  text,
  label,
  className,
}: {
  text: string | (() => string)
  label: string
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const host = buttonRef.current?.closest(COPY_TOOLS_HOST)
    if (!host) return
    if (copied) {
      host.setAttribute('data-has-copied', '')
      return () => {
        host.removeAttribute('data-has-copied')
      }
    }
    host.removeAttribute('data-has-copied')
    return undefined
  }, [copied])
  return (
    <BlockAction
      ref={buttonRef}
      label={label}
      className={className}
      data-copied={copied || undefined}
      onClick={() => {
        const copy = typeof text === 'function' ? text() : text
        if (copy === '') return
        void copyOrTell(copy, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? (
        <HugeiconsIcon
          icon={Tick02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="animate-in animation-duration-(--duration-fast) fade-in zoom-in-75"
        />
      ) : (
        <HugeiconsIcon icon={Copy01Icon} strokeWidth={1.9} aria-hidden />
      )}
    </BlockAction>
  )
}

/** Preview and Source for a block drawn from its code: an SVG or a diagram. */
export function PreviewSourceSwitch({
  source,
  onChange,
  labels,
}: {
  source: boolean
  onChange: (source: boolean) => void
  labels: { preview: string; source: string; group: string }
}) {
  return (
    <SegmentedControl
      aria-label={labels.group}
      value={source ? 'source' : 'preview'}
      onChange={(next) => onChange(next === 'source')}
      segments={[
        { value: 'preview', label: labels.preview },
        { value: 'source', label: labels.source },
      ]}
      size="small"
      itemClassName="h-5.5 px-2 text-xs font-medium"
    />
  )
}
