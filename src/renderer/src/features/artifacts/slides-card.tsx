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
import { RowMarks } from './row-marks'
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
  diagramKey = '',
}: {
  artifactId: string
  deck: DeckOutline
  slide: DeckSlide
  diagramKey?: string
}) {
  const box = useRef<HTMLSpanElement>(null)
  const inView = useInView(box)
  const pictures = useHostHas('partThumbnails') === true
  const thumbnail = usePartThumbnail(
    artifactId,
    deck.version,
    { slide: slide.number },
    pictures && inView,
    diagramKey,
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
 * dotted, in the contents card. A slide goes to its slide. In Edit the slides are dragged into another order, and added,
 * copied and removed from a slide's menu, Delete or the button after the last one.
 */
export function SlidesCard({
  artifactId,
  deck,
  current,
  changed,
  changedIn,
  marks,
  comments,
  onPick,
  writing,
  editing = null,
  diagramKey = '',
}: {
  artifactId: string
  deck: DeckOutline
  current: number
  /** The slides changed since the user last looked, and the version that did, by default. */
  changed: ReadonlySet<number>
  changedIn: number
  /** The version that last changed each slide, when not `changedIn`. */
  marks: ReadonlyMap<string, number> | undefined
  /** The open comments on each slide. */
  comments: ReadonlyMap<number, number>
  onPick: (slide: number) => void
  /** The slides an agent is writing, by number, and its mark. */
  writing?: { slides: readonly number[]; mark: ReactNode } | null
  editing?: RailEditing | null
  diagramKey?: string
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
    const item = list.current?.querySelector<HTMLElement>(`[data-slide="${current}"]`)
    const box = item?.closest<HTMLElement>('.adk-card-rail')
    if (!box || !item) return
    const pad = 8
    const by = item.getBoundingClientRect()
    const view = box.getBoundingClientRect()
    const over =
      by.top - pad < view.top ? by.top - pad - view.top : Math.max(0, by.bottom + pad - view.bottom)
    if (over === 0) return
    box.scrollBy({ top: over, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [current])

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
      data-editing={editing ? '' : undefined}
      role="listbox"
      aria-label={t('deck.slides')}
      aria-orientation="vertical"
      style={{ '--adk-ratio': `${deck.width} / ${deck.height}` } as CSSProperties}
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
              on={place === current}
              changed={
                changed.has(place)
                  ? t('pages.version', { version: marks?.get(`${place}`) ?? changedIn })
                  : null
              }
              comments={comments.get(place) ?? 0}
              held={!!writing?.slides.includes(place)}
              mark={writing?.mark}
              editing={editing}
              diagramKey={diagramKey}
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
          <HugeiconsIcon icon={Add01Icon} size={16} strokeWidth={1.9} />
          <span>{t('deck.edit.addShort')}</span>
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
  on,
  changed,
  comments,
  held,
  mark,
  editing,
  diagramKey,
  onPick,
}: {
  artifactId: string
  deck: DeckOutline
  slide: DeckSlide
  /** Where it stands, from 1, which a move in flight may have changed. */
  place: number
  index: number
  count: number
  on: boolean
  /** Which version changed it, in words. */
  changed: string | null
  comments: number
  held: boolean
  mark: ReactNode
  editing: RailEditing | null
  diagramKey: string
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
      data-dragging={isDragging || undefined}
      onClick={onPick}
      onKeyDown={(event) => {
        if (!editing || (event.key !== 'Delete' && event.key !== 'Backspace') || count <= 1) return
        event.preventDefault()
        event.stopPropagation()
        editing.onRemove(place)
      }}
    >
      <span className="adk-rail__n">{place}</span>
      <span className="adk-rail__pic">
        <span className="adk-rail__th">
          <SlideThumb artifactId={artifactId} deck={deck} slide={slide} diagramKey={diagramKey} />
        </span>
        <RowMarks writer={held ? mark : null} comments={comments} changed={changed} />
      </span>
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
