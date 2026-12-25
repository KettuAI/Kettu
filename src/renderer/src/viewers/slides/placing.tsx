// Moving and resizing what is on a slide in Edit: a click selects a part of its layout or an
// element, a drag moves it with guides to the slide's and the other items' edges and centers, the
// handles resize it, and a click on what is selected, a double click or Enter types into its text.
// A part moved for the first time pins every part of the slide where it lies, so nothing else
// moves with it.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { Slide, SlideBox } from '@shared/artifact-slides'
import {
  changesOf,
  HANDLES,
  placed,
  resized,
  rounded,
  same,
  snapped,
  type DeckChange,
  type Guides,
  type Handle,
  type Picked,
} from './placement'

/** How far the pointer moves, in screen pixels, before a press becomes a drag. */
const DRAG_PX = 3
/** How close an edge comes, in screen pixels, before it snaps to a guide. */
const SNAP_PX = 6
const NUDGE_PX = 1
const NUDGE_FAR_PX = 10

function itemSelector(picked: Picked): string {
  return picked.kind === 'element'
    ? `[data-element="${picked.index}"]`
    : `[data-box="${CSS.escape(picked.name)}"], [data-part="${CSS.escape(picked.name)}"]`
}

/** The item under a click: an element, or a part of the layout, placed or not. */
function itemAt(target: Element | null, slide: HTMLElement): Picked | null {
  const found = target?.closest<HTMLElement>('[data-element], [data-box], [data-part]')
  if (!found || !slide.contains(found)) return null
  if (found.dataset.element !== undefined) {
    return { kind: 'element', index: Number(found.dataset.element) }
  }
  const name = found.dataset.box ?? found.dataset.part
  return name ? { kind: 'part', name } : null
}

/** Where each part of the layout lies as it shows, in the slide's pixels. */
function measureParts(slide: HTMLElement, width: number): Record<string, SlideBox> {
  const frame = slide.getBoundingClientRect()
  const scale = frame.width / width || 1
  const out: Record<string, SlideBox> = {}
  for (const el of slide.querySelectorAll<HTMLElement>('[data-part]')) {
    const name = el.dataset.part!
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue
    const box = {
      x: (rect.left - frame.left) / scale,
      y: (rect.top - frame.top) / scale,
      w: rect.width / scale,
      h: rect.height / scale,
    }
    const was = out[name]
    if (!was) {
      out[name] = box
      continue
    }
    // A part drawn in pieces, as a cover's accent over its title, is the box around them all.
    const x = Math.min(was.x, box.x)
    const y = Math.min(was.y, box.y)
    out[name] = {
      x,
      y,
      w: Math.max(was.x + was.w, box.x + box.w) - x,
      h: Math.max(was.y + was.h, box.y + box.h) - y,
    }
  }
  for (const [name, box] of Object.entries(out)) out[name] = rounded(box)
  return out
}

interface Press {
  picked: Picked
  handle: Handle | null
  pointer: number
  startX: number
  startY: number
  start: SlideBox
  parts: Record<string, SlideBox>
  lines: { x: number[]; y: number[] }
  wasPicked: boolean
  moved: boolean
  box: SlideBox
}

/**
 * What a slide in Edit draws over itself and does with the pointer: `slideRef` holds the slide's
 * section, `onPreview` shows the slide as a drag leaves it and `onChange` saves where it ended.
 */
export function usePlacing({
  slideRef,
  slide,
  index,
  width,
  height,
  active,
  onPreview,
  onChange,
  onRemove,
}: {
  slideRef: RefObject<HTMLElement | null>
  slide: Slide
  index: number
  width: number
  height: number
  active: boolean
  onPreview: (slide: Slide | null) => void
  /** `rest` saves once changes stop coming, as a run of key presses does. */
  onChange: (changes: DeckChange[], rest?: boolean) => void
  /** Takes an element off the slide, as Delete asks. */
  onRemove: (element: number) => void
}): {
  overlay: ReactNode
  /** What is selected and where it lies, while it is not being dragged. */
  selected: { picked: Picked; box: SlideBox } | null
  select: (picked: Picked | null) => void
  onPointerDown: (event: ReactPointerEvent) => void
  onPointerMove: (event: ReactPointerEvent) => void
  onPointerUp: (event: ReactPointerEvent) => void
} {
  const { t } = useTranslation('viewers')
  const [picked, setPicked] = useState<Picked | null>(null)
  const [dragging, setDragging] = useState(false)
  const [guides, setGuides] = useState<Guides>({ x: null, y: null })
  const [box, setBox] = useState<SlideBox | null>(null)
  // The slide's scale on screen, which keeps the handles their size.
  const [z, setZ] = useState(1)
  const press = useRef<Press | null>(null)
  const frame = useRef<HTMLDivElement>(null)

  // A turn of the slide or leaving Edit lets go of what was selected.
  const [seen, setSeen] = useState({ index, active })
  if (seen.index !== index || seen.active !== active) {
    setSeen({ index, active })
    setPicked(null)
  }

  const scale = () => {
    const el = slideRef.current
    return el ? el.getBoundingClientRect().width / width || 1 : 1
  }

  // Where the selected item lies, read from the slide as it shows.
  const measure = useCallback(() => {
    const el = slideRef.current
    if (!el || !picked) return setBox(null)
    setZ(el.getBoundingClientRect().width / width || 1)
    if (picked.kind === 'element') {
      const element = slide.elements?.[picked.index]
      return setBox(element ? { x: element.x, y: element.y, w: element.w, h: element.h } : null)
    }
    const pinned = slide.boxes?.[picked.name]
    setBox(pinned ?? measureParts(el, width)[picked.name] ?? null)
  }, [slideRef, picked, slide, width])
  useLayoutEffect(() => {
    if (!press.current?.moved) measure()
  }, [measure])

  const lines = (exclude: Picked): { x: number[]; y: number[] } => {
    const el = slideRef.current
    const x = [0, width / 2, width]
    const y = [0, height / 2, height]
    const add = (b: SlideBox) => {
      x.push(b.x, b.x + b.w / 2, b.x + b.w)
      y.push(b.y, b.y + b.h / 2, b.y + b.h)
    }
    slide.elements?.forEach((element, i) => {
      if (!same(exclude, { kind: 'element', index: i })) add(element)
    })
    const parts = slide.boxes ?? (el ? measureParts(el, width) : {})
    for (const [name, b] of Object.entries(parts)) {
      if (b && !same(exclude, { kind: 'part', name })) add(b)
    }
    return { x, y }
  }

  const focusFrame = () => {
    window.focus()
    if (frame.current) {
      frame.current.focus({ preventScroll: true })
      return
    }
    requestAnimationFrame(() => {
      window.focus()
      frame.current?.focus({ preventScroll: true })
    })
  }

  /** Types into the selected item's text at the pointer, or at its start. */
  const typeInto = (target: Element | null, x?: number, y?: number) => {
    const el = slideRef.current
    if (!el || !picked) return
    const item = el.querySelector(itemSelector(picked))
    const text =
      target?.closest<HTMLElement>('[contenteditable]') ??
      item?.querySelector<HTMLElement>('[contenteditable]') ??
      (item instanceof HTMLElement && item.isContentEditable ? item : null)
    if (!text) return
    text.focus({ preventScroll: true })
    const range = x !== undefined && y !== undefined ? document.caretRangeFromPoint(x, y) : null
    if (range && text.contains(range.startContainer)) {
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
  }

  const start = (event: ReactPointerEvent, item: Picked, handle: Handle | null, from: SlideBox) => {
    const el = slideRef.current
    if (!el) return
    const parts = item.kind === 'part' && !slide.boxes ? measureParts(el, width) : {}
    press.current = {
      picked: item,
      handle,
      pointer: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      start: from,
      parts,
      lines: lines(item),
      wasPicked: same(picked, item),
      moved: false,
      box: from,
    }
    ;(event.target as Element).setPointerCapture?.(event.pointerId)
  }

  const onPointerDown = (event: ReactPointerEvent) => {
    if (!active || event.button !== 0) return
    const el = slideRef.current
    const target = event.target as Element
    if (!el || frame.current?.contains(target)) return
    const item = itemAt(target, el)
    if (!item) {
      if (picked) setPicked(null)
      return
    }
    const typing =
      document.activeElement instanceof HTMLElement &&
      document.activeElement.isContentEditable &&
      el.querySelector(itemSelector(item))?.contains(document.activeElement)
    if (typing && same(item, picked)) return
    event.preventDefault()
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    let from: SlideBox | undefined
    if (item.kind === 'element') {
      const element = slide.elements?.[item.index]
      if (element) from = { x: element.x, y: element.y, w: element.w, h: element.h }
    } else {
      from = slide.boxes?.[item.name] ?? measureParts(el, width)[item.name]
    }
    if (!from) return
    setPicked(item)
    setBox(from)
    start(event, item, null, from)
    focusFrame()
  }

  const onMove = (event: ReactPointerEvent) => {
    const now = press.current
    if (!now || event.pointerId !== now.pointer) return
    const z = scale()
    const sx = event.clientX - now.startX
    const sy = event.clientY - now.startY
    if (!now.moved && Math.hypot(sx, sy) < DRAG_PX) return
    if (!now.moved) setDragging(true)
    now.moved = true
    const dx = sx / z
    const dy = sy / z
    let next: SlideBox
    let shown: Guides = { x: null, y: null }
    if (now.handle) {
      next = resized(now.start, now.handle, dx, dy, event.shiftKey)
    } else {
      const moved = { ...now.start, x: now.start.x + dx, y: now.start.y + dy }
      const snap = event.altKey
        ? { box: moved, guides: shown }
        : snapped(moved, now.lines, SNAP_PX / z)
      next = snap.box
      shown = snap.guides
    }
    next = rounded(next)
    now.box = next
    setBox(next)
    setGuides(shown)
    onPreview(placed(slide, now.picked, next, now.parts))
  }

  const onUp = (event: ReactPointerEvent) => {
    const now = press.current
    if (!now || event.pointerId !== now.pointer) return
    press.current = null
    setDragging(false)
    setGuides({ x: null, y: null })
    if (now.moved) {
      const next = placed(slide, now.picked, now.box, now.parts)
      onChange(changesOf(next, index, now.picked, now.box))
      onPreview(null)
      focusFrame()
    } else if (now.wasPicked && !now.handle) {
      typeInto(
        document.elementFromPoint(event.clientX, event.clientY),
        event.clientX,
        event.clientY,
      )
    }
  }

  const nudge = (dx: number, dy: number) => {
    if (!picked || !box) return
    const next = rounded({ ...box, x: box.x + dx, y: box.y + dy })
    const el = slideRef.current
    const parts = picked.kind === 'part' && !slide.boxes && el ? measureParts(el, width) : {}
    setBox(next)
    onChange(changesOf(placed(slide, picked, next, parts), index, picked, next), true)
  }

  // Esc out of a text goes back to its selection, and a second Esc lets go of it.
  useEffect(() => {
    const el = slideRef.current
    if (!active || !el) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !picked) return
      const target = event.target as HTMLElement
      if (!target.isContentEditable || !el.contains(target)) return
      event.preventDefault()
      event.stopPropagation()
      target.blur()
      focusFrame()
    }
    el.addEventListener('keydown', onKey, true)
    return () => el.removeEventListener('keydown', onKey, true)
  })

  const onKeyDown = (event: ReactKeyboardEvent) => {
    const far = event.shiftKey ? NUDGE_FAR_PX : NUDGE_PX
    const step: Record<string, [number, number]> = {
      ArrowLeft: [-far, 0],
      ArrowRight: [far, 0],
      ArrowUp: [0, -far],
      ArrowDown: [0, far],
    }
    const move = step[event.key]
    if (move) {
      event.preventDefault()
      nudge(...move)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setPicked(null)
      frame.current?.blur()
    } else if (
      (event.key === 'Delete' || event.key === 'Backspace') &&
      picked?.kind === 'element'
    ) {
      event.preventDefault()
      setPicked(null)
      onRemove(picked.index)
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      typeInto(null)
    }
  }

  const overlay =
    active && picked && box ? (
      <div className="slide-overlay" style={{ '--slide-select-z': z } as CSSProperties}>
        {guides.x !== null && (
          <span className="slide-guide" data-axis="x" style={{ left: guides.x }} aria-hidden />
        )}
        {guides.y !== null && (
          <span className="slide-guide" data-axis="y" style={{ top: guides.y }} aria-hidden />
        )}
        <div
          ref={frame}
          className="slide-select"
          role="group"
          tabIndex={-1}
          data-kettu-keys=""
          aria-label={t('slides.selected')}
          style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
          onKeyDown={onKeyDown}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            const handle = (event.target as HTMLElement).dataset.handle as Handle | undefined
            if (!handle) return
            event.preventDefault()
            event.stopPropagation()
            start(event, picked, handle, box)
          }}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        >
          {HANDLES.map((handle) => (
            <i key={handle} className="slide-handle" data-handle={handle} aria-hidden />
          ))}
        </div>
      </div>
    ) : null

  const select = useCallback((next: Picked | null) => {
    setPicked(next)
    // Its frame mounts with the selection; the keys go to it once it has.
    requestAnimationFrame(() => frame.current?.focus({ preventScroll: true }))
  }, [])

  return {
    overlay,
    selected: active && picked && box && !dragging ? { picked, box } : null,
    select,
    onPointerDown,
    onPointerMove: onMove,
    onPointerUp: onUp,
  }
}
