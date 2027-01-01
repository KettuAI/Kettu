import { Layout2ColumnIcon, Layout2RowIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { setFileDiffStyle, useFileDiffStyle, type DiffStyle } from '@renderer/stores/diff-style'

/** One column or the old and new file side by side, shared with full-file diff tabs. */
export function DiffStyleToggle() {
  const { t } = useTranslation('files')
  const style = useFileDiffStyle((s) => s.style)
  return (
    <SegmentedControl<DiffStyle>
      aria-label={t('diff.style')}
      variant="tray"
      size="sm"
      value={style}
      onChange={setFileDiffStyle}
      options={[
        {
          value: 'unified',
          icon: <PaneIcon icon={Layout2RowIcon} />,
          ariaLabel: t('diff.unified'),
        },
        { value: 'split', icon: <PaneIcon icon={Layout2ColumnIcon} />, ariaLabel: t('diff.split') },
      ]}
    />
  )
}
