import { PlusSignIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Diagram } from '@shared/diagram/format'
import { setViewerState } from '@renderer/stores/artifact-viewer'
import type { BarPlace } from './viewer-bar'

/** The page of a diagram the bar names, whose menu goes to the others (and adds a page in Edit). */
export function useDiagramPlace(
  id: string,
  diagram: Diagram | null,
  at: number,
  /** Who writes the page `written` now, which is said while another page shows. */
  writer: BarPlace['writer'],
  written: string | null,
  onAddPage?: (() => void) | null,
): BarPlace | null {
  const { t } = useTranslation('artifacts')
  const pages = diagram?.pages ?? []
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
    items: [
      ...pages.map((page, i) => ({
        label: page.name,
        checked: i === at,
        onSelect: () => setViewerState(id, { page: page.id }),
      })),
      ...(onAddPage
        ? [
            {
              label: t('diagram.edit.addPage'),
              icon: PlusSignIcon,
              divider: true,
              onSelect: onAddPage,
            },
          ]
        : []),
    ],
    writer: written !== null && written !== current.id ? writer : null,
  }
}
