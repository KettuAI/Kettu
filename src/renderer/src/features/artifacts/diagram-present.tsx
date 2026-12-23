import { useMemo } from 'react'
import { PagePicture } from '@renderer/viewers/diagram/page-drawing'
import { PresentStage, type PresentSheet } from './present-stage'
import { drawingOf, type ReadDiagram } from './use-diagram'

/** A page fills a slide's shape, whatever its own is. */
const WIDTH = 1280
const HEIGHT = 720

/** Presenting a diagram page by page, on the stage a deck and a canvas present on. */
export function DiagramPresent({
  read,
  title,
  start,
  onExit,
}: {
  read: ReadDiagram
  title: string
  start: string
  onExit: (last: string) => void
}) {
  const { pages } = read.diagram
  const sheets = useMemo<PresentSheet[]>(
    () =>
      pages.map((page) => ({
        key: page.id,
        width: WIDTH,
        height: HEIGHT,
        name: page.name,
        group: '',
        groupName: '',
      })),
    [pages],
  )
  const picture = (sheet: PresentSheet) => {
    const page = pages.find(({ id }) => id === sheet.key)
    return page ? (
      <div className="k-dgm-slide">
        <PagePicture drawing={drawingOf(page)} title={page.name} margin={48} most={1.5} />
      </div>
    ) : null
  }
  return (
    <PresentStage
      title={title}
      sheets={sheets}
      start={start}
      onExit={onExit}
      renderSheet={picture}
      renderThumb={picture}
    />
  )
}
