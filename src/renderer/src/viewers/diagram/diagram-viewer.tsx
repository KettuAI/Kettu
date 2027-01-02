import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MinusSignIcon, PlusSignIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ViewerConfig, ViewerView } from '@shared/artifact-types'
import { drawPage, streamOf } from '@shared/diagram/drawing'
import { parseDiagram, type Diagram } from '@shared/diagram/format'
import { atMaxZoom, atMinZoom } from '@renderer/features/artifacts/camera'
import { Button } from '@renderer/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader } from '@renderer/components/ui/empty'
import { Spinner } from '@renderer/components/ui/spinner'
import { markReady, remembered } from '../common/boot'
import { useContent } from '../common/use-content'
import { PagePicture } from './page-drawing'
import { PageStage } from './page-stage'
import { useDiagramCamera, type Insets } from './use-camera'

const REMEMBERED = 'kettu-diagram-page'

function Message({ text }: { text: string }) {
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyDescription>{text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

export function DiagramViewer({ config, view }: { config: ViewerConfig; view: ViewerView }) {
  const { t } = useTranslation('viewers')
  const { text, failed } = useContent(config)
  const parsed = useMemo(() => (text === null ? null : parseDiagram(text)), [text])
  if (parsed && 'problems' in parsed) {
    return <Message text={t('load.invalid', { reason: parsed.problems.join(' ') })} />
  }
  if (failed) return <Message text={t('load.failed')} />
  if (!parsed) {
    return (
      <div className="grid h-full place-items-center">
        <Spinner className="text-muted-foreground" />
      </div>
    )
  }
  return view === 'normal' ? (
    <Player diagram={parsed.diagram} />
  ) : (
    <Still diagram={parsed.diagram} thumbnail={view === 'thumbnail'} />
  )
}

/** One page filling a thumbnail, or every page under the other for a print. */
function Still({ diagram, thumbnail }: { diagram: Diagram; thumbnail: boolean }) {
  const asked = new URLSearchParams(location.search).get('diagramPage')
  const pages = thumbnail
    ? [diagram.pages.find((page) => page.id === asked) ?? diagram.pages[0]!]
    : diagram.pages
  useLayoutEffect(() => {
    void markReady()
  }, [])
  return (
    <div className={thumbnail ? 'kdv-thumb' : 'kdv-print'}>
      {pages.map((page) => (
        <section key={page.id}>
          {!thumbnail && pages.length > 1 && <h2>{page.name}</h2>}
          <PagePicture drawing={drawPage(page)} title={page.name} />
        </section>
      ))}
    </div>
  )
}

const BARS: Insets = { top: 0, bottom: 40, left: 0, right: 0 }
const TABBED: Insets = { ...BARS, top: 16 }

/** The page a published diagram is: its pages, panned and zoomed, and nothing that changes it. */
function Player({ diagram }: { diagram: Diagram }) {
  const { t } = useTranslation('viewers')
  const [pageId, setPage] = useState(() => remembered.get(REMEMBERED))
  const page = diagram.pages.find(({ id }) => id === pageId) ?? diagram.pages[0]!
  const drawing = useMemo(() => drawPage(page), [page])
  const [chosen, setChosen] = useState<string | null>(null)
  const stream = useMemo(
    () =>
      chosen && page.nodes.some((node) => node.id === chosen && node.shape !== 'lane')
        ? streamOf(
            page,
            chosen,
            drawing.edges.map((edge) => edge.key),
          )
        : null,
    [chosen, page, drawing],
  )
  const [stage, setStage] = useState<HTMLElement | null>(null)
  const many = diagram.pages.length > 1
  const view = useDiagramCamera(stage, page.id, drawing.bounds, many ? TABBED : BARS)
  const tabs = useRef<HTMLDivElement>(null)

  useEffect(() => remembered.set(REMEMBERED, page.id), [page.id])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') return setChosen(null)
      const by = event.key === 'PageDown' ? 1 : event.key === 'PageUp' ? -1 : 0
      const next = by && diagram.pages[diagram.pages.indexOf(page) + by]
      if (!next) return
      event.preventDefault()
      setChosen(null)
      setPage(next.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [diagram, page])
  useEffect(() => {
    tabs.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [page.id])

  const zoom = view.camera?.z ?? 1
  return (
    <main className="kdv">
      <PageStage
        stageRef={setStage}
        drawing={drawing}
        view={view}
        label={page.name}
        pageKey={page.id}
        stream={stream}
        selected={useMemo(() => new Set(chosen ? [chosen] : []), [chosen])}
        onNode={(id) => setChosen((was) => (was === id ? null : id))}
        onGround={() => setChosen(null)}
      />
      {many && (
        <div ref={tabs} className="kdv-tabs" role="tablist" aria-label={t('diagram.pages')}>
          {diagram.pages.map((each) => (
            <button
              key={each.id}
              type="button"
              role="tab"
              aria-selected={each === page}
              onClick={() => {
                setChosen(null)
                setPage(each.id)
              }}
            >
              {each.name}
            </button>
          ))}
        </div>
      )}
      <div className="kdv-zoom" role="toolbar" aria-label={t('diagram.zoom')}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('diagram.zoomOut')}
          disabled={atMinZoom(zoom)}
          onClick={() => view.zoomStep(-1)}
        >
          <HugeiconsIcon icon={MinusSignIcon} strokeWidth={1.9} aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="compact"
          className="kdv-zoom__level"
          aria-label={t('diagram.fit')}
          title={t('diagram.fit')}
          onClick={view.fit}
        >
          {Math.round(zoom * 100)}%
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('diagram.zoomIn')}
          disabled={atMaxZoom(zoom)}
          onClick={() => view.zoomStep(1)}
        >
          <HugeiconsIcon icon={PlusSignIcon} strokeWidth={1.9} aria-hidden />
        </Button>
      </div>
    </main>
  )
}
