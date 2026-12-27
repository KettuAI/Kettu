import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { AlertCircleIcon, ImageNotFound01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { galleryItemsOf, type ReplyCard } from '@shared/reply-cards'
import { cn } from '@renderer/lib/utils'
import { ConfirmedLink } from '../link-confirm'
import { FrameRing } from '../media/frame'
import { MessagePicture } from '../media/message-picture'
import { imageSurface } from '../media/surface'
import { useFilePicture } from '../media/use-file-picture'
import { useMediaFile } from '../media/use-media-file'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Icon, Wait } from './parts'

const GAP = 14
const PER_ROW = 4
/** The aspect a picture is given until its own is known. */
const GUESS = 4 / 3
/** Minimum column width so captions stay readable instead of collapsing into narrow columns. */
const MIN_COL_WIDE = 180
/** Bounds for a tile's outer frame aspect so tall portraits and wide banners never crush captions. */
const MIN_BOX_ASPECT = 0.68
const MIN_PORTRAIT_BOX_ASPECT = 0.76
const MAX_BOX_ASPECT = 2.4
/** Ratios below this count as portrait so a row of tall screenshots gets extra vertical room. */
const PORTRAIT_CUTOFF = 0.85
/** Captions up to this length without a separate detail cell read as bold short labels. */
const SHORT_CAPTION_LIMIT = 28

function clampBoxAspect(actual: number, minBox: number): number {
  return Math.max(minBox, Math.min(MAX_BOX_ASPECT, actual))
}

/** Pictures side by side at one height, uncropped with readable captions; each opens in the viewer. */
export function Gallery({ card }: { card: ReplyCard }) {
  const { width, narrow, large } = useCard()
  const [aspects, setAspects] = useState<Readonly<Record<string, number>>>({})
  const learn = useCallback(
    (path: string, aspect: number) =>
      setAspects((old) =>
        old[path] !== undefined && Math.abs(old[path] - aspect) < 0.005
          ? old
          : { ...old, [path]: aspect },
      ),
    [],
  )
  const pictures = galleryItemsOf(card)
  const waiting = card.done ? 0 : Math.max(0, 3 - pictures.length)
  const actualAspectOf = (path: string) => {
    const known = aspects[path]
    return known && Number.isFinite(known) && known > 0 ? known : GUESS
  }
  const perRow = narrow
    ? PER_ROW
    : Math.max(1, Math.min(PER_ROW, Math.floor((width + GAP) / (MIN_COL_WIDE + GAP))))
  const rows: (typeof pictures)[] = []
  for (let i = 0; i < pictures.length; i += perRow) rows.push(pictures.slice(i, i + perRow))
  if (rows.length === 0) rows.push([])

  return rows.map((row, r) => {
    const extra = r === rows.length - 1 ? waiting : 0
    const allPortrait =
      row.length > 0 &&
      extra === 0 &&
      row.every(({ path }) => {
        const known = aspects[path]
        return known !== undefined && known < PORTRAIT_CUTOFF
      })
    const minBox = allPortrait ? MIN_PORTRAIT_BOX_ASPECT : MIN_BOX_ASPECT
    const boxAspectOf = (path: string) => clampBoxAspect(actualAspectOf(path), minBox)
    const highest = large
      ? allPortrait
        ? 580
        : 440
      : narrow
        ? allPortrait
          ? 280
          : 204
        : allPortrait
          ? 420
          : 280
    const sum = row.reduce((all, { path }) => all + boxAspectOf(path), 0) + extra * GUESS
    const gaps = GAP * (row.length + extra - 1)
    const minRowBox = row.reduce(
      (min, { path }) => Math.min(min, boxAspectOf(path)),
      extra > 0 ? GUESS : MAX_BOX_ASPECT,
    )
    const naturalHeight = sum > 0 ? (width - gaps) / sum : highest
    // Too narrow to show them side by side at a useful size or readable caption width: a strip to slide.
    const slides =
      narrow && row.length + extra > 1 && (naturalHeight < 140 || minRowBox * naturalHeight < 156)
    const slideHeight = allPortrait ? 260 : 200
    const maxSlideWidth = Math.max(200, Math.floor(width * 0.86))
    return (
      <div
        key={r}
        className="rc-gallery"
        data-slides={slides || undefined}
        style={{ maxWidth: slides ? undefined : px(Math.ceil(sum * highest + gaps)) }}
      >
        {row.map(({ path, caption, detail }, i) => {
          const actual = actualAspectOf(path)
          const box = clampBoxAspect(actual, minBox)
          const framedStage = aspects[path] !== undefined && Math.abs(actual - box) > 0.04
          const slideWidth = Math.min(maxSlideWidth, Math.max(196, Math.round(box * slideHeight)))
          return (
            <figure
              key={`${i}:${path}`}
              style={slides ? { width: px(slideWidth), flex: 'none' } : { flex: `${box} 1 0` }}
            >
              <Picture
                path={path}
                name={caption}
                boxAspect={box}
                framedStage={framedStage}
                onAspect={learn}
              />
              {(caption || detail) && (
                <figcaption>
                  {caption &&
                    (detail || caption.length <= SHORT_CAPTION_LIMIT ? (
                      <b>
                        <CardText>{caption}</CardText>
                      </b>
                    ) : (
                      <span className="rc-gallery-caption">
                        <CardText>{caption}</CardText>
                      </span>
                    ))}
                  {detail && (
                    <span>
                      <CardText>{detail}</CardText>
                    </span>
                  )}
                </figcaption>
              )}
            </figure>
          )
        })}
        {Array.from({ length: extra }, (_, i) => (
          <figure key={`wait-${i}`} style={{ flex: `${GUESS} 1 0` }}>
            <Wait width="100%" className="rc-picture-wait" />
          </figure>
        ))}
      </div>
    )
  })
}

function Picture({
  path,
  name,
  boxAspect,
  framedStage,
  onAspect,
}: {
  path: string
  name: string
  boxAspect: number
  framedStage: boolean
  onAspect: (path: string, aspect: number) => void
}) {
  const { t } = useTranslation('session')
  const near = useRef<HTMLSpanElement>(null)
  const media = useMediaFile(path, 'image', near)
  const picture = useFilePicture(path, media.name)
  const { shown } = media
  const grantWidth =
    shown.kind === 'granted' && shown.grant.kind === 'image' ? shown.grant.width : undefined
  const grantHeight =
    shown.kind === 'granted' && shown.grant.kind === 'image' ? shown.grant.height : undefined

  // Learn natural aspect from the host's media grant before the image finishes decoding.
  useEffect(() => {
    if (grantWidth && grantHeight && grantHeight > 0) {
      onAspect(path, grantWidth / grantHeight)
    }
  }, [grantWidth, grantHeight, onAspect, path])

  const box: CSSProperties = { aspectRatio: String(boxAspect) }
  if (/^https?:/i.test(path)) {
    return (
      <span className="rc-picture" style={box}>
        <ConfirmedLink url={path}>{name || path}</ConfirmedLink>
      </span>
    )
  }
  if (shown.kind === 'granted' && shown.grant.kind === 'image' && !shown.grant.tooLarge) {
    const { grant } = shown
    const surface = imageSurface({ path: media.name, mimeType: grant.mimeType })
    const isSvg = grant.mimeType === 'image/svg+xml'
    return (
      <MessagePicture picture={picture} className="block min-w-0">
        <button
          type="button"
          className={cn('rc-picture', !framedStage && surface === 'checker' && 'checkerboard')}
          data-stage={framedStage ? '' : undefined}
          style={box}
          data-viewer-key={media.viewerKey}
          aria-label={t('media.openImage', { name: name || media.name })}
          onClick={(event) => media.open(event.currentTarget, name)}
        >
          <img
            src={grant.url}
            alt=""
            draggable={false}
            decoding="async"
            loading="lazy"
            className={cn(
              isSvg && 'rc-picture-svg',
              framedStage && surface === 'checker' && 'checkerboard',
            )}
            onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
              if (naturalWidth > 0 && naturalHeight > 0) {
                onAspect(path, naturalWidth / naturalHeight)
              }
            }}
            onError={() => media.failed(grant, null)}
          />
          <FrameRing />
        </button>
      </MessagePicture>
    )
  }
  if (media.enabled && shown.kind === 'asking') {
    return (
      <span ref={near} className="block">
        <Wait width="100%" className="rc-picture-wait" />
      </span>
    )
  }
  const failed = shown.kind === 'failed'
  const canRetry = media.enabled && (failed || shown.kind === 'missing')
  const title = failed
    ? t('media.cannotReadShort', { message: shown.message })
    : media.enabled
      ? t('media.notFound', { path })
      : path
  const content = (
    <>
      <Icon
        icon={failed ? AlertCircleIcon : ImageNotFound01Icon}
        size={18}
        className={failed ? 'text-danger' : undefined}
      />
      <span>{media.name}</span>
    </>
  )
  if (canRetry) {
    return (
      <span ref={near} className="block">
        <button
          type="button"
          className="rc-picture rc-picture-retry"
          style={box}
          title={title}
          aria-label={t('media.retryFile', { name: media.name })}
          onClick={media.retry}
        >
          {content}
        </button>
      </span>
    )
  }
  return (
    <span ref={near} className="rc-picture" style={box} title={title}>
      {content}
    </span>
  )
}
