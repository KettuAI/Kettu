import { useCallback, useRef, useState, type CSSProperties } from 'react'
import { ImageNotFound01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ReplyCard } from '@shared/reply-cards'
import { ConfirmedLink } from '../link-confirm'
import { FrameRing } from '../media/frame'
import { MessagePicture } from '../media/message-picture'
import { useFilePicture } from '../media/use-file-picture'
import { useMediaFile } from '../media/use-media-file'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Icon, Wait } from './parts'

const GAP = 14
const PER_ROW = 4
/** The aspect a picture is given until its own is known. */
const GUESS = 4 / 3

const pathOf = (cell: string): string =>
  (/\(([^)\s]+)\)/.exec(cell)?.[1] ?? cell).replaceAll('`', '').trim()

/** Pictures side by side at one height, each as wide as it is; each opens in the viewer. */
export function Gallery({ card }: { card: ReplyCard }) {
  const { width, narrow } = useCard()
  const [aspects, setAspects] = useState<Readonly<Record<string, number>>>({})
  const learn = useCallback(
    (path: string, aspect: number) =>
      setAspects((old) => (old[path] === aspect ? old : { ...old, [path]: aspect })),
    [],
  )
  const pictures = card.rows.map((row) => ({
    path: pathOf(row[0] ?? ''),
    name: row[1] ?? '',
    detail: row.slice(2).filter(Boolean).join(' · '),
  }))
  const waiting = card.done ? 0 : Math.max(0, 3 - pictures.length)
  const aspectOf = (path: string) => Math.max(0.3, Math.min(4, aspects[path] ?? GUESS))
  const highest = narrow ? 196 : 268
  const rows: (typeof pictures)[] = []
  for (let i = 0; i < pictures.length; i += PER_ROW) rows.push(pictures.slice(i, i + PER_ROW))
  if (rows.length === 0) rows.push([])
  return rows.map((row, r) => {
    const extra = r === rows.length - 1 ? waiting : 0
    const sum = row.reduce((all, { path }) => all + aspectOf(path), 0) + extra * GUESS
    const gaps = GAP * (row.length + extra - 1)
    // Too narrow to show them side by side at a useful size: a strip to slide.
    const slides = narrow && (width - gaps) / sum < 140
    return (
      <div
        key={r}
        className="rc-gallery"
        data-slides={slides || undefined}
        style={{ maxWidth: slides ? undefined : px(Math.ceil(sum * highest + gaps)) }}
      >
        {row.map(({ path, name, detail }, i) => (
          <figure
            key={i}
            style={
              slides
                ? { width: px(Math.round(aspectOf(path) * 200)), flex: 'none' }
                : { flex: `${aspectOf(path)} 1 0` }
            }
          >
            <Picture path={path} name={name} aspect={aspectOf(path)} onAspect={learn} />
            {(name || detail) && (
              <figcaption>
                {name && (
                  <b>
                    <CardText>{name}</CardText>
                  </b>
                )}
                {detail && (
                  <span>
                    <CardText>{detail}</CardText>
                  </span>
                )}
              </figcaption>
            )}
          </figure>
        ))}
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
  aspect,
  onAspect,
}: {
  path: string
  name: string
  aspect: number
  onAspect: (path: string, aspect: number) => void
}) {
  const { t } = useTranslation('session')
  const near = useRef<HTMLSpanElement>(null)
  const media = useMediaFile(path, 'image', near)
  const picture = useFilePicture(path, media.name)
  const { shown } = media
  const box: CSSProperties = { aspectRatio: String(aspect) }
  if (/^https?:/i.test(path)) {
    return (
      <span className="rc-picture" style={box}>
        <ConfirmedLink url={path}>{name || path}</ConfirmedLink>
      </span>
    )
  }
  if (shown.kind === 'granted' && shown.grant.kind === 'image' && !shown.grant.tooLarge) {
    const { grant } = shown
    return (
      <MessagePicture picture={picture} className="block min-w-0">
        <button
          type="button"
          className="rc-picture"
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
            onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
              if (naturalHeight > 0) onAspect(path, naturalWidth / naturalHeight)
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
  return (
    <span
      ref={near}
      className="rc-picture"
      style={box}
      title={media.enabled ? t('media.notFound', { path }) : path}
    >
      <Icon icon={ImageNotFound01Icon} size={18} />
      <span>{media.name}</span>
    </span>
  )
}
