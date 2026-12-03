// The bar over a text or shape selected on a slide in Edit: its text's size, weight, slant, color,
// alignment and points, a shape's fill, and taking it off the slide.

import { useLayoutEffect, useRef, useState } from 'react'
import {
  AlignBottomIcon,
  AlignTopIcon,
  AlignVerticalCenterIcon,
  Delete02Icon,
  LeftToRightListBulletIcon,
  MinusSignIcon,
  PaintBucketIcon,
  PlusSignIcon,
  TextAlignCenterIcon,
  TextAlignLeftIcon,
  TextAlignRightIcon,
  TextBoldIcon,
  TextColorIcon,
  TextItalicIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  DECK_PALETTES,
  DECK_SWATCHES,
  ELEMENT_TEXT_SIZE,
  LIMITS,
  type DeckTheme,
  type SlideElement,
  type TextStyle,
} from '@shared/artifact-slides'

/** The sizes the steppers walk through, in the slide's pixels. */
const SIZES = [12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 88, 96, 120]
const ALIGNS = ['left', 'center', 'right'] as const
const VALIGNS = ['top', 'middle', 'bottom'] as const
const ALIGN_ICONS = {
  left: TextAlignLeftIcon,
  center: TextAlignCenterIcon,
  right: TextAlignRightIcon,
} as const
const VALIGN_ICONS = {
  top: AlignTopIcon,
  middle: AlignVerticalCenterIcon,
  bottom: AlignBottomIcon,
} as const
/** The room kept between the bar and what it is over, in the frame's pixels. */
const GAP = 8

export type Styled = Extract<SlideElement, { type: 'text' | 'shape' }>
/** A field of a text or shape set to a value, or taken off. */
export type StyleChange = { key: keyof TextStyle | 'fill'; value: unknown }

function next<T>(list: readonly T[], at: T): T {
  return list[(list.indexOf(at) + 1) % list.length]!
}

function stepped(size: number, by: 1 | -1): number {
  const after = by > 0 ? SIZES.find((s) => s > size) : SIZES.findLast((s) => s < size)
  return Math.min(LIMITS.maxSize, Math.max(LIMITS.minSize, after ?? size))
}

export function FormatBar({
  element,
  theme,
  box,
  bounds,
  onStyle,
  onRemove,
}: {
  element: Styled
  theme: DeckTheme
  /** What it is over, in the frame's pixels. */
  box: { left: number; top: number; width: number; height: number }
  /** The frame's size, which the bar stays inside. */
  bounds: { width: number; height: number }
  onStyle: (change: StyleChange) => void
  onRemove: () => void
}) {
  const { t } = useTranslation('viewers')
  const bar = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [swatches, setSwatches] = useState<'color' | 'fill' | null>(null)
  useLayoutEffect(() => {
    const el = bar.current
    if (el) setSize({ width: el.offsetWidth, height: el.offsetHeight })
  }, [swatches, element.type])

  const shape = element.type === 'shape'
  const fontSize = element.size ?? ELEMENT_TEXT_SIZE
  const align = element.align ?? (shape ? 'center' : 'left')
  const valign = element.valign ?? (shape ? 'middle' : 'top')
  const palette = DECK_PALETTES[theme]
  const colors = [palette.text, palette.muted, palette.accent, ...DECK_SWATCHES]

  // Above what it is over, or under it where there is no room above; inside the frame either way.
  const above = box.top - size.height - GAP
  const top =
    above >= 0
      ? above
      : Math.min(box.top + box.height + GAP, Math.max(0, bounds.height - size.height))
  const left = Math.max(0, Math.min(box.left, bounds.width - size.width))

  const button = (
    label: string,
    icon: IconSvgElement,
    onClick: () => void,
    pressed?: boolean,
    disabled?: boolean,
  ) => (
    <button
      type="button"
      className="slide-fmt__btn"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <HugeiconsIcon icon={icon} size={15} strokeWidth={1.9} />
    </button>
  )

  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={t('slides.format.label')}
      className="slide-fmt"
      style={{ left, top }}
      // Keeps the selection, and the text being typed into, where it is.
      onPointerDown={(event) => {
        event.stopPropagation()
        if (!(event.target as Element).closest('input')) event.preventDefault()
      }}
    >
      <div className="slide-fmt__row">
        {button(
          t('slides.format.smaller'),
          MinusSignIcon,
          () => onStyle({ key: 'size', value: stepped(fontSize, -1) }),
          undefined,
          fontSize <= LIMITS.minSize,
        )}
        <span className="slide-fmt__size" aria-label={t('slides.format.size')}>
          {Math.round(fontSize)}
        </span>
        {button(
          t('slides.format.larger'),
          PlusSignIcon,
          () => onStyle({ key: 'size', value: stepped(fontSize, 1) }),
          undefined,
          fontSize >= LIMITS.maxSize,
        )}
        <span className="slide-fmt__rule" aria-hidden />
        {button(
          t('slides.format.bold'),
          TextBoldIcon,
          () => onStyle({ key: 'bold', value: !element.bold }),
          !!element.bold,
        )}
        {button(
          t('slides.format.italic'),
          TextItalicIcon,
          () => onStyle({ key: 'italic', value: !element.italic }),
          !!element.italic,
        )}
        {button(
          t('slides.format.color'),
          TextColorIcon,
          () => setSwatches((on) => (on === 'color' ? null : 'color')),
          swatches === 'color',
        )}
        {shape &&
          button(
            t('slides.format.fill'),
            PaintBucketIcon,
            () => setSwatches((on) => (on === 'fill' ? null : 'fill')),
            swatches === 'fill',
          )}
        <span className="slide-fmt__rule" aria-hidden />
        {button(t(`slides.format.align.${align}`), ALIGN_ICONS[align], () =>
          onStyle({ key: 'align', value: next(ALIGNS, align) }),
        )}
        {button(t(`slides.format.valign.${valign}`), VALIGN_ICONS[valign], () =>
          onStyle({ key: 'valign', value: next(VALIGNS, valign) }),
        )}
        {button(
          t('slides.format.bullets'),
          LeftToRightListBulletIcon,
          () => onStyle({ key: 'bullets', value: !element.bullets }),
          !!element.bullets,
        )}
        <span className="slide-fmt__rule" aria-hidden />
        {button(t('slides.format.remove'), Delete02Icon, onRemove)}
      </div>
      {swatches && (
        <div
          className="slide-fmt__row slide-fmt__swatches"
          role="group"
          aria-label={t(`slides.format.${swatches}`)}
        >
          {colors.map((color) => {
            const on =
              (swatches === 'color'
                ? element.color
                : element.type === 'shape'
                  ? element.fill
                  : undefined) === color
            return (
              <button
                key={color}
                type="button"
                className="slide-fmt__swatch"
                aria-label={color}
                title={color}
                aria-pressed={on}
                style={{ background: color }}
                onClick={() => onStyle({ key: swatches, value: color })}
              />
            )
          })}
          <button
            type="button"
            className="slide-fmt__swatch"
            data-none=""
            title={t(swatches === 'color' ? 'slides.format.colorAuto' : 'slides.format.fillNone')}
            aria-label={t(
              swatches === 'color' ? 'slides.format.colorAuto' : 'slides.format.fillNone',
            )}
            onClick={() => onStyle({ key: swatches, value: undefined })}
          />
        </div>
      )}
    </div>
  )
}
