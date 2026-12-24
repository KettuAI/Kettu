import { useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { DiffImage, DiffImages } from '@shared/git'
import { bytes } from '@renderer/lib/format'

export type ImageLayout = 'beside' | 'over'

interface Pixels {
  width: number
  height: number
}

const sourceOf = (image: DiffImage) => `data:${image.mimeType};base64,${image.data}`

function Size({ image, pixels }: { image: DiffImage; pixels: Pixels | null }) {
  const { t } = useTranslation('files')
  return (
    <span className="tabular">
      {bytes(image.size)}
      {pixels && ` · ${t('hoverPreview.imageDimensions', { ...pixels })}`}
    </span>
  )
}

function Beside({ image, label }: { image: DiffImage; label: string }) {
  const [pixels, setPixels] = useState<Pixels | null>(null)
  return (
    <figure className="kp-diff-images__side">
      <img
        src={sourceOf(image)}
        alt={label}
        draggable={false}
        onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) =>
          setPixels({ width, height })
        }
      />
      <figcaption>
        {label} <Size image={image} pixels={pixels} />
      </figcaption>
    </figure>
  )
}

const KEY_STEPS: Record<string, number> = {
  ArrowLeft: -2,
  ArrowRight: 2,
  PageDown: -10,
  PageUp: 10,
}

/** Both pictures at one scale from one corner: before left of the divider, after right of it. */
function Over({ before, after }: { before: DiffImage; after: DiffImage }) {
  const { t } = useTranslation('files')
  const [sizes, setSizes] = useState<{ before?: Pixels; after?: Pixels }>({})
  const [split, setSplit] = useState(50)
  const frame = useRef<HTMLDivElement>(null)
  const width = Math.max(sizes.before?.width ?? 0, sizes.after?.width ?? 0, 1)
  const height = Math.max(sizes.before?.height ?? 0, sizes.after?.height ?? 0, 1)
  const ready = sizes.before !== undefined && sizes.after !== undefined

  const move = (event: PointerEvent) => {
    const box = frame.current?.getBoundingClientRect()
    if (!box?.width) return
    setSplit(Math.min(100, Math.max(0, ((event.clientX - box.left) / box.width) * 100)))
  }
  const layer = (side: 'before' | 'after', image: DiffImage) => {
    const own = sizes[side]
    return (
      <div
        className="kp-diff-images__layer"
        style={{
          clipPath: side === 'before' ? `inset(0 ${100 - split}% 0 0)` : `inset(0 0 0 ${split}%)`,
        }}
      >
        <img
          src={sourceOf(image)}
          alt={t(side === 'before' ? 'diff.imageBefore' : 'diff.imageAfter')}
          draggable={false}
          onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
            setSizes((all) => ({ ...all, [side]: { width: naturalWidth, height: naturalHeight } }))
          }
          style={
            own && {
              width: `${(own.width / width) * 100}%`,
              height: `${(own.height / height) * 100}%`,
            }
          }
        />
      </div>
    )
  }
  return (
    <figure className="kp-diff-images__side">
      <div
        ref={frame}
        className="kp-diff-images__over"
        data-ready={ready || undefined}
        style={{ '--image-width': width, '--image-height': height } as CSSProperties}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          move(event)
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event)
        }}
      >
        {layer('before', before)}
        {layer('after', after)}
        <div
          role="slider"
          tabIndex={0}
          aria-label={t('diff.imageDivider')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(split)}
          className="kp-diff-images__divider"
          style={{ left: `${split}%` }}
          onKeyDown={(event) => {
            const by = KEY_STEPS[event.key]
            const to = event.key === 'Home' ? 0 : event.key === 'End' ? 100 : by && split + by
            if (to === undefined) return
            event.preventDefault()
            setSplit(Math.min(100, Math.max(0, to)))
          }}
        />
      </div>
      <figcaption className="kp-diff-images__both">
        <span>
          {t('diff.imageBefore')} <Size image={before} pixels={sizes.before ?? null} />
        </span>
        <span>
          {t('diff.imageAfter')} <Size image={after} pixels={sizes.after ?? null} />
        </span>
      </figcaption>
    </figure>
  )
}

/** A changed picture: its two sides beside or over each other, or the one side there is. */
export function DiffImagesView({ images, layout }: { images: DiffImages; layout: ImageLayout }) {
  const { t } = useTranslation('files')
  const { before, after } = images
  return (
    <div className="kp-diff-images">
      {before && after && layout === 'over' ? (
        <Over before={before} after={after} />
      ) : (
        <>
          {before && <Beside image={before} label={t('diff.imageBefore')} />}
          {after && <Beside image={after} label={t('diff.imageAfter')} />}
        </>
      )}
    </div>
  )
}
