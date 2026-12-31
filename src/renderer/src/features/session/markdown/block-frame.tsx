import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
import { cn } from '@renderer/lib/utils'
import {
  findPictureViewport,
  hasControlsRoom,
  MIN_PICTURE_SCALE,
  observePictureElements,
  pictureInlineSizes,
  retainPictureControls,
} from './picture-layout'

const DRAG_THRESHOLD_PX = 3

type PictureOverflow = { left: boolean; right: boolean }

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
 * A picture drawn from a block, an SVG or a diagram: transparent and borderless in the prose,
 * centered at its own width and never wider than the text around it. One that is wider shrinks
 * down to `minScale`, then scrolls inside the column with edge fades and mouse drag-pan support.
 * The hover controls stand beside the column where the page has room, else in a frosted pill at
 * the picture's top right corner.
 */
export function BlockPicture({
  actions,
  open,
  paper,
  naturalWidth,
  minScale = MIN_PICTURE_SCALE,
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
  /** Intrinsic CSS pixel width of the diagram or SVG. */
  naturalWidth?: number
  /** The smallest share of that width it is shown at. */
  minScale?: number
}) {
  const root = useRef<HTMLDivElement>(null)
  const picture = useRef<HTMLImageElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const scrolledRef = useRef(false)
  const [loaded, setLoaded] = useState<{ src: string | undefined; width: number } | null>(null)
  const [beside, setBeside] = useState(false)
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

  const updateBeside = useCallback(() => {
    const el = root.current
    const viewport = el && findPictureViewport(el)
    setBeside(viewport ? hasControlsRoom(el, viewport) : false)
  }, [])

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

  useLayoutEffect(() => {
    updateBeside()
  }, [updateBeside])

  useLayoutEffect(() => {
    const el = root.current
    if (!el || !beside) return
    const around = [
      el.closest('[data-slot="message-scroller-item"]'),
      el.closest('.markdown-chunk'),
    ].flatMap((part) => (part ? [retainPictureControls(part)] : []))
    return () => {
      for (const release of around) release()
    }
  }, [beside])

  useEffect(() => {
    const el = stage.current
    const host = root.current
    if (!el || !host) return
    let frame = 0
    const onResize = () => {
      updateBeside()
      updateOverflow(false)
    }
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
    if (host.parentElement) targets.push(host.parentElement)
    const viewport = findPictureViewport(host)
    if (viewport) targets.push(viewport)
    const stopObserving = observePictureElements(targets, onResize)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      stopObserving()
      el.removeEventListener('scroll', onScroll)
    }
  }, [updateBeside, updateOverflow, intrinsicWidth, props.src])

  useEffect(() => {
    const frame = requestAnimationFrame(() => updateOverflow(true))
    return () => cancelAnimationFrame(frame)
  }, [updateOverflow])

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
          '--picture-min-width': `${Math.round(intrinsicWidth * minScale)}px`,
        } as CSSProperties)
      : style

  return (
    <div
      ref={root}
      data-block-frame=""
      data-paper={paper || undefined}
      data-beside={beside || undefined}
      data-scrollable={scrollable || undefined}
      className="block-picture"
    >
      <div className="block-picture-actions">
        {open && (
          <BlockAction label={open.label} onClick={opened}>
            <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={1.9} aria-hidden />
          </BlockAction>
        )}
        {actions}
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
