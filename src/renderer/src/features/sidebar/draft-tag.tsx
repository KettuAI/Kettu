import { PencilEdit02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'

/**
 * Marks a row whose composer holds something unsent; `selected` on a row with the selected fill.
 * The stylesheet turns it into its pencil where a badge leaves the title too little room.
 */
export function DraftTag({ selected = false }: { selected?: boolean }) {
  const { t } = useTranslation('sidebar')
  return (
    <span
      data-kettu-slot="row-badge"
      data-session-draft-tag=""
      data-surface={selected ? '' : undefined}
      title={t('row.draftTooltip')}
      className="kettu-draft-tag"
    >
      <span className="kettu-draft-tag__text">{t('row.draft')}</span>
      <Glyph icon={PencilEdit02Icon} size={11} className="kettu-draft-tag__icon" />
    </span>
  )
}
