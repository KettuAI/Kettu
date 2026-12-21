import { useContext } from 'react'
import { useTranslation } from 'react-i18next'
import { HostHoverContext } from './host-hover-context'
import { useHostLabel } from './host-label'

/**
 * In Flat, where rows from several computers sit together with no computer on them, the
 * computer a row lives on, for screen readers only. `shown` leaves it out where the row already
 * names it.
 */
export function RowHostName({ hostId, shown = false }: { hostId: string | null; shown?: boolean }) {
  const { t } = useTranslation('sidebar')
  const hover = useContext(HostHoverContext)
  const name = useHostLabel(hostId)
  if (!hover?.flat || shown) return null
  return <span className="sr-only">{`, ${t('rowMenu.onHost', { name })}`}</span>
}
