import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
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

/**
 * A deck's slides, numbered, with their pictures, the one on screen picked out and the changed ones
 * dotted: a rail along the stage's left edge, or a strip under the slide where the viewer is
 * narrow. A slide goes to its slide.
 */
export function SlidesRail({
  artifactId,
  deck,
  current,
  changed,
  layout,
  onPick,
  writing,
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
  style?: CSSProperties
}) {
  const { t } = useTranslation('artifacts')
  const list = useRef<HTMLDivElement>(null)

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

  return (
    <div
      ref={list}
      className="adk-rail"
      data-layout={layout}
      role="listbox"
      aria-label={t('deck.slides')}
      aria-orientation={layout === 'strip' ? 'horizontal' : 'vertical'}
      style={{ '--adk-ratio': `${deck.width} / ${deck.height}`, ...style } as CSSProperties}
    >
      {deck.slides.map((slide) => {
        const on = slide.number === current
        const held = !!writing?.slides.includes(slide.number)
        return (
          <button
            key={slide.number}
            type="button"
            role="option"
            aria-selected={on}
            title={slideName(slide)}
            className="adk-rail__item"
            data-slide={slide.number}
            data-changed={changed.has(slide.number) || undefined}
            onClick={() => onPick(slide.number)}
          >
            {layout === 'rail' && <span className="adk-rail__n">{slide.number}</span>}
            <span className="adk-rail__th">
              <SlideThumb artifactId={artifactId} deck={deck} slide={slide} />
            </span>
            {held && writing && (
              <span className="adk-rail__writer" aria-label={t('viewer.writing.row')}>
                {writing.mark}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
