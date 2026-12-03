import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Copy01Icon,
  Delete02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { tabSensors } from '@renderer/components/tab-sensors'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { useHostHas } from '@renderer/lib/host-features'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { usePartThumbnail } from './thumbnails'
import { slideName, type DeckOutline, type DeckSlide } from './use-deck'
import { useInView } from './use-in-view'

/**
 * A slide's picture as the host draws it; where it draws none, or until it has, the slide's title
 * on the deck's own colors, so a deck on any host has something to find a slide by.
 */
export function SlideThumb({
  artifactId,
  deck,
  slide,
}: {
  artifactId: string
  deck: DeckOutline
  slide: DeckSlide
}) {
  const box = useRef<HTMLSpanElement>(null)
  const inView = useInView(box)
  const pictures = useHostHas('partThumbnails') === true
  const thumbnail = usePartThumbnail(
    artifactId,
    deck.version,
    { slide: slide.number },
    pictures && inView,
  )
  const style = {
    '--adk-sketch-bg': deck.palette.background,
    '--adk-sketch-ink': deck.palette.text,
    '--adk-sketch-accent': deck.palette.accent,
  } as CSSProperties
  return (
    <span ref={box} className="adk-thumb" style={style}>
      {thumbnail.state === 'ready' ? (
        <img src={thumbnail.src} alt="" draggable={false} />
      ) : (
        <span className="adk-sketch" aria-hidden>
          <i />
          {slide.title && <b>{slide.title}</b>}
        </span>
      )}
    </span>
  )
}

/** What the rail does with the deck in Edit; slides count from 1. */
export interface RailEditing {
  onAdd: (after: number) => void
  onCopy: (slide: number) => void
  onRemove: (slide: number) => void
  onMove: (slide: number, to: number) => void
}

/**
 * A deck's slides, numbered, with their pictures, the one on screen picked out and the changed ones
 * dotted: a rail along the stage's left edge, or a strip under the slide where the viewer is
 * narrow. A slide goes to its slide. In Edit the slides are dragged into another order, and added,
 * copied and removed from a slide's menu, Delete or the button after the last one.
 */
export function SlidesRail({
  artifactId,
  deck,
  current,
  changed,
  layout,
  onPick,
  writing,
  editing = null,
  style,
}: {
  artifactId: string
  deck: DeckOutline
  current: number
  /** The slides the version that came in changed. */
  changed: ReadonlySet<number>
  layout: 'rail' | 'strip'
  onPick: (slide: number) => void
  /** The slides an agent is writing, by number, and its mark. */
  writing?: { slides: readonly number[]; mark: ReactNode } | null
  editing?: RailEditing | null
  style?: CSSProperties
}) {
  const { t } = useTranslation('artifacts')
  const list = useRef<HTMLDivElement>(null)
  // A move shows at once; the deck's next version brings the same order.
  const [moved, setMoved] = useState<{ version: number; order: number[] } | null>(null)
  const order =
    moved && moved.version === deck.version ? moved.order : deck.slides.map((s) => s.number)
  // A drag let go outside the list puts the slides back where they were.
  const [drawn, setDrawn] = useState(0)

  // Scrolls the list alone, never the stage it lies on.
  useEffect(() => {
    const box = list.current
    const item = box?.querySelector<HTMLElement>(`[data-slide="${current}"]`)
    if (!box || !item) return
    const across = layout === 'strip'
    const start = across ? item.offsetLeft : item.offsetTop
    const size = across ? item.offsetWidth : item.offsetHeight
    const view = across ? box.clientWidth : box.clientHeight
    const at = across ? box.scrollLeft : box.scrollTop
    const pad = 12
    const to =
      start - pad < at
        ? start - pad
        : start + size + pad > at + view
          ? start + size + pad - view
          : at
    if (to === at) return
    box.scrollTo({
      [across ? 'left' : 'top']: to,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }, [current, layout])

  const dragEnded = (event: DragEndEvent) => {
    if (event.canceled || !editing) return
    const source = event.operation.source ?? null
    if (!isSortable(source)) return
    const slide = Number(String(source.id).slice(1))
    if (source.index === source.initialIndex) {
      // A press held long enough to pick a slide up and let go where it was is a click.
      if (event.nativeEvent?.type.startsWith('pointer')) onPick(slide)
      return
    }
    const box = list.current?.getBoundingClientRect()
    const { current: at } = event.operation.position
    if (!box || at.x < box.left || at.x > box.right || at.y < box.top || at.y > box.bottom) {
      setDrawn((n) => n + 1)
      return
    }
    setMoved({
      version: deck.version,
      order: order.toSpliced(source.initialIndex, 1).toSpliced(source.index, 0, slide),
    })
    editing.onMove(source.initialIndex + 1, source.index + 1)
  }

  const count = deck.slides.length
  return (
    <div
      ref={list}
      className="adk-rail"
      data-layout={layout}
      data-editing={editing ? '' : undefined}
      role="listbox"
      aria-label={t('deck.slides')}
      aria-orientation={layout === 'strip' ? 'horizontal' : 'vertical'}
      style={{ '--adk-ratio': `${deck.width} / ${deck.height}`, ...style } as CSSProperties}
    >
      <DragDropProvider key={drawn} sensors={tabSensors} onDragEnd={dragEnded}>
        {order.map((number, i) => {
          const slide = deck.slides[number - 1]
          if (!slide) return null
          const place = i + 1
          return (
            <RailItem
              key={number}
              artifactId={artifactId}
              deck={deck}
              slide={slide}
              place={place}
              index={i}
              count={count}
              layout={layout}
              on={place === current}
              changed={changed.has(place)}
              held={!!writing?.slides.includes(place)}
              mark={writing?.mark}
              editing={editing}
              onPick={() => onPick(place)}
            />
          )
        })}
      </DragDropProvider>
      {editing && (
        <button
          type="button"
          className="adk-rail__add"
          title={t('deck.edit.add')}
          aria-label={t('deck.edit.add')}
          onClick={() => editing.onAdd(count)}
        >
          <HugeiconsIcon icon={Add01Icon} size={15} strokeWidth={1.9} />
          {layout === 'rail' && <span>{t('deck.edit.addShort')}</span>}
        </button>
      )}
    </div>
  )
}

function RailItem({
  artifactId,
  deck,
  slide,
  place,
  index,
  count,
  layout,
  on,
  changed,
  held,
  mark,
  editing,
  onPick,
}: {
  artifactId: string
  deck: DeckOutline
  slide: DeckSlide
  /** Where it stands, from 1, which a move in flight may have changed. */
  place: number
  index: number
  count: number
  layout: 'rail' | 'strip'
  on: boolean
  changed: boolean
  held: boolean
  mark: ReactNode
  editing: RailEditing | null
  onPick: () => void
}) {
  const { t } = useTranslation('artifacts')
  const { ref, isDragging } = useSortable({
    id: `s${slide.number}`,
    index,
    disabled: !editing,
  })
  const button = (
    <button
      ref={ref}
      type="button"
      role="option"
      aria-selected={on}
      title={slideName(slide)}
      className="adk-rail__item"
      data-slide={place}
      data-changed={changed || undefined}
      data-dragging={isDragging || undefined}
      onClick={onPick}
      onKeyDown={(event) => {
        if (!editing || (event.key !== 'Delete' && event.key !== 'Backspace') || count <= 1) return
        event.preventDefault()
        event.stopPropagation()
        editing.onRemove(place)
      }}
    >
      {layout === 'rail' && <span className="adk-rail__n">{place}</span>}
      <span className="adk-rail__th">
        <SlideThumb artifactId={artifactId} deck={deck} slide={slide} />
      </span>
      {held && (
        <span className="adk-rail__writer" aria-label={t('viewer.writing.row')}>
          {mark}
        </span>
      )}
    </button>
  )
  if (!editing) return button
  return (
    <ContextMenu>
      <ContextMenuTrigger render={button} />
      <ContextMenuContent>
        <ContextMenuItem onClick={() => editing.onAdd(place)}>
          <HugeiconsIcon icon={Add01Icon} strokeWidth={1.9} />
          {t('deck.edit.add')}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => editing.onCopy(place)}>
          <HugeiconsIcon icon={Copy01Icon} strokeWidth={1.9} />
          {t('deck.edit.copy')}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={place <= 1} onClick={() => editing.onMove(place, place - 1)}>
          <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={1.9} />
          {t('deck.edit.up')}
        </ContextMenuItem>
        <ContextMenuItem disabled={place >= count} onClick={() => editing.onMove(place, place + 1)}>
          <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.9} />
          {t('deck.edit.down')}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          disabled={count <= 1}
          onClick={() => editing.onRemove(place)}
        >
          <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.9} />
          {t('deck.edit.remove')}
          <ContextMenuShortcut>⌫</ContextMenuShortcut>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
