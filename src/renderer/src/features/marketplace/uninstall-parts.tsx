// What an uninstall confirmation lists: everything that goes with the item, and how Undo works.

import { Settings02Icon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Group, Line } from './plugin-install'

export interface RemovedRow {
  key: string
  icon: IconSvgElement
  title: string
  note?: string
}

/** "Also removed", one row each, then the line that says how Undo works. */
export function RemovesList({ rows, undoNote }: { rows: RemovedRow[]; undoNote: string }) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mx-removes">
      <Group heading={t('get.uninstall.removes')}>
        {rows.length > 0 ? (
          rows.map((row) => (
            <Line key={row.key} icon={row.icon} title={row.title} note={row.note} />
          ))
        ) : (
          <Line icon={Settings02Icon} title={t('get.uninstall.nothingElse')} />
        )}
      </Group>
      <p className="mx-removes__undo">{undoNote}</p>
    </div>
  )
}
