// A PowerPoint file's slides one under another, read by pptxtojson into the slides format and
// drawn by the deck viewer's own slide, read-only, into a shadow root so neither the deck's styles
// nor the app's reach the other. Only pictures the file holds are shown: pptxtojson reads nothing
// from outside the file, and the mapping keeps only embedded data. Loaded when such a file opens.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { parse } from 'pptxtojson/dist/index.js'
import { slideSize, type Deck } from '@shared/artifact-slides'
import { imageInfo } from '@shared/image-info'
import { OFFICE_PREVIEW_LIMIT } from '@shared/media'
import { mapPresentation, pptxChartLabels } from '@shared/pptx-deck'
import { readMedia } from '@renderer/lib/media-bytes'
import { deckStyle } from '@renderer/viewers/slides/deck'
import { SlideView } from '@renderer/viewers/slides/slide'
import slidesCss from '@renderer/viewers/slides/slides.css?raw'
import type { DocumentFailure } from './document-failure'
import { Lines } from './file-preview'
import { holdsEncryptedPackage, isOle2 } from './office-bytes'
import './word-viewer.css'

/** The room around the slides, on each side of the pane. */
const MARGIN = 24
const GAP = 16

// The viewer's own sheet pulls in the app's theme, which a constructed sheet cannot import and
// which the slides inherit through the host anyway.
const SHADOW_CSS = `${slidesCss.replace(/^@import[^;]*;/gm, '')}
:host {
  display: block;
  -webkit-user-select: text;
  user-select: text;
}
.pptx-deck {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: ${GAP}px;
  padding: ${MARGIN}px;
}
.pptx-frame {
  flex: none;
  overflow: hidden;
  border-radius: 4px;
  box-shadow: var(--elevation-page);
  content-visibility: auto;
}
.pptx-frame > div {
  transform-origin: top left;
}
::selection {
  background: var(--selection);
}
.pptx-deck::highlight(file-note) {
  background-color: var(--comment-mark);
}
`

/** Where each deck was left, as a share of its height, so another tab and back finds the place. */
const positions = new BoundedMap<string, number>(100)

/** The deck with each picture's path in it replaced by the URL it is shown from. */
function withPictures(deck: Deck, urls: ReadonlyMap<string, string>): Deck {
  const swap = (value: unknown): unknown => {
    if (typeof value === 'string') return urls.get(value) ?? value
    if (Array.isArray(value)) return value.map(swap)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v)]))
    }
    return value
  }
  return swap(deck) as Deck
}

export default function PptxStage({
  viewKey,
  url,
  name,
  onFailed,
}: {
  viewKey: string
  url: string
  name: string
  onFailed: (failure: DocumentFailure) => void
}) {
  const { t } = useTranslation('files')
  const scroll = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const [deck, setDeck] = useState<Deck | null>(null)
  const [mount, setMount] = useState<HTMLElement | null>(null)
  const [width, setWidth] = useState(0)
  const latest = useRef(onFailed)
  useEffect(() => {
    latest.current = onFailed
  })

  useEffect(() => {
    const reading = new AbortController()
    const urls: string[] = []
    let disposed = false
    const start = async () => {
      let bytes: Uint8Array
      try {
        bytes = await readMedia(url, reading.signal)
      } catch {
        if (!disposed) latest.current('unreadable')
        return
      }
      if (bytes.length > OFFICE_PREVIEW_LIMIT) return latest.current('unreadable')
      if (isOle2(bytes)) {
        return latest.current(holdsEncryptedPackage(bytes) ? 'encrypted' : 'invalid')
      }
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      const [found, labels] = await Promise.all([
        parse(buffer as ArrayBuffer, { imageMode: 'base64', videoMode: 'none', audioMode: 'none' }),
        pptxChartLabels(bytes),
      ])
      if (disposed) return
      const read = mapPresentation(found, labels)
      const byPath = new Map<string, string>()
      for (const image of read.images) {
        const type = imageInfo(image.data)?.type
        if (!type) continue
        const blob = new Blob([image.data as Uint8Array<ArrayBuffer>], { type: `image/${type}` })
        const shown = URL.createObjectURL(blob)
        urls.push(shown)
        byPath.set(image.path, shown)
      }
      setDeck(withPictures(read.deck, byPath))
    }
    start().catch(() => {
      if (!disposed) latest.current('invalid')
    })
    return () => {
      disposed = true
      reading.abort()
      for (const shown of urls) URL.revokeObjectURL(shown)
    }
  }, [url])

  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    const shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' })
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(SHADOW_CSS)
    shadow.adoptedStyleSheets = [sheet]
    const root = document.createElement('div')
    shadow.replaceChildren(root)
    setMount(root)
    return () => {
      shadow.replaceChildren()
      setMount(null)
    }
  }, [])

  useLayoutEffect(() => {
    const container = scroll.current
    if (!container) return
    const measure = () => setWidth(container.clientWidth)
    measure()
    const resizeDefer = createShellResizeDeferrer(container, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(container)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])

  // Back to the place left, once the slides are laid out.
  useLayoutEffect(() => {
    const container = scroll.current
    if (!container || !deck || width === 0) return
    container.scrollTop = (positions.get(viewKey) ?? 0) * container.scrollHeight
    const onScroll = () => {
      positions.set(viewKey, container.scrollTop / Math.max(1, container.scrollHeight))
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => container.removeEventListener('scroll', onScroll)
  }, [deck, width, viewKey])

  const size = slideSize(deck?.aspect)
  const scale = Math.max(0.1, Math.min(1, (width - 2 * MARGIN) / size.width))
  const slides = useMemo(
    () =>
      deck?.slides.map((slide, i) => (
        <SlideView
          key={i}
          slide={slide}
          index={i}
          editing={null}
          label={t('preview.slideLabel', { n: i + 1 })}
        />
      )) ?? [],
    [deck, t],
  )

  return (
    <div className="absolute inset-0" data-selectable="">
      <div ref={scroll} tabIndex={0} role="group" aria-label={name} className="kp-word__scroll">
        <div ref={host} data-shadow-pages="" />
      </div>
      {mount &&
        deck &&
        width > 0 &&
        createPortal(
          <div className="pptx-deck" style={deckStyle(deck)}>
            {slides.map((slide, i) => (
              <div
                key={i}
                className="pptx-frame"
                style={{ width: size.width * scale, height: size.height * scale }}
              >
                <div
                  style={{
                    width: size.width,
                    height: size.height,
                    transform: `scale(${scale})`,
                  }}
                >
                  {slide}
                </div>
              </div>
            ))}
          </div>,
          mount,
        )}
      {!deck && (
        <div className="absolute inset-0 bg-surface">
          <Lines />
        </div>
      )}
    </div>
  )
}
