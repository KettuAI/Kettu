// The viewer bar's Export button: a type's own formats saved where the user chooses (and a
// document's Markdown copied), or a page's files and its image.

import type { IconSvgElement } from '@hugeicons/react'
import {
  Copy01Icon,
  Csv01Icon,
  Doc01Icon,
  Download04Icon,
  File02Icon,
  FolderOpenIcon,
  Image01Icon,
  Pdf01Icon,
  PresentationBarChart01Icon,
  Xls01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  CONTENT_ENTRIES,
  EXPORT_FORMATS,
  type ArtifactExportFormat,
  type ArtifactTypeName,
} from '@shared/artifact-types'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { artifactRefOf, errorMessage, host } from '@renderer/lib/host'
import { useHostHas } from '@renderer/lib/host-features'
import { canSaveFolders, exportWith } from './menu-entries'
import { useShell } from './viewer-shell-context'

const FORMATS = {
  docx: { label: 'doc.export.word', icon: Doc01Icon },
  pptx: { label: 'export.powerpoint', icon: PresentationBarChart01Icon },
  xlsx: { label: 'export.excel', icon: Xls01Icon },
  csv: { label: 'export.csv', icon: Csv01Icon },
  pdf: { label: 'doc.export.pdf', icon: Pdf01Icon },
  md: { label: 'doc.export.markdown', icon: File02Icon },
} as const satisfies Record<ArtifactExportFormat, { label: string; icon: IconSvgElement }>

export function ArtifactExport({
  id,
  title,
  version,
  files,
  type,
  onDownloadPng,
}: {
  id: string
  title: string
  version: number
  /** The version's files: Markdown with pictures, or a page of several, is saved as a folder. */
  files: number
  /** The type it was made from; null for a page. */
  type: ArtifactTypeName | null
  /** Saves a single page as an image, where a host can render it. */
  onDownloadPng?: () => void
}) {
  const { t } = useTranslation('artifacts')
  // Narrower than wide, the bar's tools drop their words.
  const labelled = useShell().tier === 'wide'
  // A PDF is printed by a desktop app, also for the web client it serves.
  const prints = useHostHas('thumbnails')
  const noFolder = files > 1 && !canSaveFolders()
  const tile = (format: string, icon: IconSvgElement) => (
    <span className="ads-export__tile" data-format={format}>
      <Icon icon={icon} size={15} />
    </span>
  )
  const items: MenuItem[] = []
  if (type) {
    for (const format of EXPORT_FORMATS[type]) {
      if (format === 'pdf' && !prints) continue
      const shape = FORMATS[format]
      const blocked = format === 'md' && noFolder
      items.push({
        label: t(shape.label),
        logo: tile(format, shape.icon),
        description: blocked ? t('menu.exportNoFolders') : undefined,
        shortcut: blocked
          ? undefined
          : format === 'md' && files > 1
            ? t('doc.export.withPictures')
            : `.${format}`,
        disabled: blocked,
        onSelect: () =>
          exportWith(title, () =>
            window.kettu.artifacts.exportAs(artifactRefOf(id), version, format),
          ),
      })
    }
    if (type === 'document') {
      items.push({
        label: t('doc.export.copy'),
        icon: Copy01Icon,
        divider: true,
        onSelect: () =>
          void host('artifacts.file', { id, version, path: CONTENT_ENTRIES.document })
            .then(({ bytes }) => navigator.clipboard.writeText(new TextDecoder().decode(bytes)))
            .then(
              () => toast(t('doc.export.copied')),
              (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
            ),
      })
    }
  } else {
    items.push({
      label: t('export.files'),
      logo: tile('files', FolderOpenIcon),
      description: noFolder ? t('menu.exportNoFolders') : undefined,
      shortcut: noFolder ? undefined : t('export.fileCount', { count: files }),
      disabled: noFolder,
      onSelect: () =>
        exportWith(title, () => window.kettu.artifacts.export(artifactRefOf(id), version)),
    })
    if (onDownloadPng) {
      items.push({
        label: t('canvas.downloadPng'),
        logo: tile('png', Image01Icon),
        shortcut: '.png',
        onSelect: onDownloadPng,
      })
    }
  }
  if (items.length === 0) return null
  return (
    <Dropdown
      align="end"
      className="ads-export"
      items={items}
      title={t('doc.export.title')}
      trigger={({ open, toggle }) => (
        <Button
          size="compact"
          className="avs-bar__export"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={labelled ? undefined : t('doc.export.button')}
          title={labelled ? undefined : t('doc.export.button')}
          onClick={toggle}
        >
          <Icon icon={Download04Icon} size={15} />
          {labelled && t('doc.export.button')}
        </Button>
      )}
    />
  )
}
