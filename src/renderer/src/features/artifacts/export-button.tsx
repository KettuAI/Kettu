// The viewer bar's Export button: a type's own formats saved where the user chooses (and a
// document saved into its project or its Markdown copied), or a page's files and its image.

import { Download04Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'

import { useExportItems, type ExportProps } from './use-export-items'

/** Export in the bar's right group, quiet like the tools beside it. */
export function ExportButton({ words, ...props }: ExportProps & { words: boolean }) {
  const { t } = useTranslation('artifacts')
  const items = useExportItems(props)
  if (items.length === 0) return null
  return (
    <Dropdown
      align="end"
      className="ads-export"
      items={items}
      title={t('doc.export.title')}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="avs-btn"
          data-word="export"
          data-words={words || undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={words ? undefined : t('doc.export.button')}
          title={words ? undefined : t('doc.export.button')}
          onClick={toggle}
        >
          <Icon icon={Download04Icon} size={16} />
          {words && <span>{t('doc.export.button')}</span>}
        </button>
      )}
    />
  )
}
