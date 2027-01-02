import type { IconSvgElement } from '@hugeicons/react'
import {
  Folder01Icon,
  FolderAddIcon,
  FolderRemoveIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import type { CardDrag, DropTarget } from './shelf-drag'
import type { Folder } from './shelf-model'
import './shelf.css'

/** How many folders the tray names at most, one more than the page has columns. */
const NAMED = 5

/** Where dragged cards can go from anywhere on the page, along its foot while they are held. */
export function ShelfTray({
  drag,
  columns,
  folders,
  pinned,
  inside,
}: {
  drag: CardDrag
  columns: number
  /** The folders the cards could go into. */
  folders: readonly Folder[]
  /** All that is dragged is pinned. */
  pinned: boolean
  /** Some of it is in a folder. */
  inside: boolean
}) {
  const { t } = useTranslation('artifacts')
  const chip = (drop: DropTarget, icon: IconSvgElement, label: string) => (
    <span
      key={drop}
      className="k-af-tray__chip"
      data-drop={drop}
      data-over={drag.over === drop || undefined}
    >
      <Icon icon={icon} size={14} />
      <span>{label}</span>
    </span>
  )
  const named = Math.min(NAMED, columns + 1)
  const more = folders.length - named
  return (
    <div className="k-af-tray" aria-hidden>
      <span className="k-af-tray__lead">
        {drag.ids.length > 1
          ? t('folder.dropLeadMany', { count: drag.ids.length })
          : t('folder.dropLead')}
      </span>
      {pinned ? chip('unpin', PinOffIcon, t('menu.unpin')) : chip('pin', PinIcon, t('menu.pin'))}
      {folders
        .slice(0, named)
        .map((folder) => chip(`folder:${folder.id}`, Folder01Icon, folder.name))}
      {more > 0 && chip('more', MoreHorizontalIcon, t('folder.dropMore', { count: more }))}
      {inside && chip('out', FolderRemoveIcon, t('folder.moveOut'))}
      {chip('new', FolderAddIcon, t('folder.new'))}
    </div>
  )
}
