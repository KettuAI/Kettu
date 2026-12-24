import { useTranslation } from 'react-i18next'
import { setViewerState } from '@renderer/stores/artifact-viewer'
import type { ReadDiagram } from './use-diagram'
import type { BarPlace } from './viewer-bar'

/** The page of a diagram the bar names, whose menu goes to the others. */
export function useDiagramPlace(
  id: string,
  read: ReadDiagram | null,
  at: number,
  /** Who writes the page `written` now, which is said while another page shows. */
  writer: BarPlace['writer'],
  written: string | null,
): BarPlace | null {
  const { t } = useTranslation('artifacts')
  const pages = read?.diagram.pages ?? []
  const current = pages[at]
  if (!current) return null
  return {
    key: current.id,
    name: current.name,
    count:
      pages.length > 1
        ? t('sheet.changeAt', { number: at + 1, count: pages.length })
        : t('pages.chipTotal', { count: 1 }),
    label: t('pages.title'),
    items: pages.map((page, i) => ({
      label: page.name,
      checked: i === at,
      onSelect: () => setViewerState(id, { page: page.id }),
    })),
    writer: written !== null && written !== current.id ? writer : null,
  }
}
